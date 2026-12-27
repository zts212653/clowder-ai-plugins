// ACP agent (towards the Clowder Host) backed by one ZCode CLI app-server child process.
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import * as map from './mapping.mjs';
import { NdjsonPeer, RPC, RpcError } from './rpc.mjs';
import * as runtime from './zcode-runtime.mjs';

const ZCODE_PROTOCOL = Object.freeze({ name: 'ZCode Protocol', version: 1 });
const DELIVERY_KIND = 'desktop-continuous';
const SESSION_TIMEOUT_MS = 120_000;
const CONTROL_TIMEOUT_MS = 30_000;
/** ACP wants a prompt answer soon after session/cancel; ZCode normally ends a stopped turn in <100ms. */
const CANCEL_GRACE_MS = 10_000;
/** A new prompt waits this long for a stopped turn to wind down before giving up. */
const IDLE_WAIT_MS = 30_000;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

class Turn {
  cancelRequested = false;
  settled = false;
  sawText = false;
  completed;
  failed;
  #resolve;
  #reject;
  #endedResolve;

  constructor() {
    this.result = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.ended = new Promise((resolve) => {
      this.#endedResolve = resolve;
    });
  }

  resolve(value) {
    if (this.settled) return;
    this.settled = true;
    this.#resolve(value);
  }

  reject(error) {
    if (this.settled) return;
    this.settled = true;
    this.#reject(error);
  }

  /** ZCode finished (or can no longer finish) this turn. */
  markEnded() {
    this.#endedResolve();
  }
}

/** One ACP session/prompt request, registered before its first await. */
class PromptRequest {
  cancelled = false;
  /** @type {Turn | undefined} set once the prompt has been handed to ZCode */
  turn;
  #wake;

  constructor() {
    this.cancelSignal = new Promise((resolve) => {
      this.#wake = resolve;
    });
  }

  cancel() {
    this.cancelled = true;
    this.#wake();
  }
}

/**
 * Only session/create and session/resume list every model under model.available. Later patches
 * and the session/setModel answer list just the current one, so adopt their selection only.
 */
function withoutShrinking(model, { available, ...selection } = {}) {
  return { ...model, ...selection };
}

class SessionState {
  subscribed = false;
  /**
   * 'open', or 'closing' / 'reopening' while its ZCode session is being closed (by
   * session/close, or by a resume with a new binding until the new subscription is in
   * place). Only open sessions accept prompts and settings changes.
   */
  state = 'open';
  /** @type {PromptRequest | undefined} the ACP prompt in flight */
  prompt;
  /** @type {Turn | undefined} the turn ZCode is running (may outlive its ACP answer after a cancel) */
  turn;
  /** cwd + MCP servers ZCode built this session's connections from (see #resumeSession). */
  binding;
  /** Host MCP servers attached since the last prompt; ZCode connects them asynchronously. */
  connectingMcpServers = [];
  /** Resolves once ZCode has finished the latest turn; new prompts wait on it. */
  idle = Promise.resolve();
  /** Tool calls of the running turn: announced to the Host, and those with a final status. */
  announcedTools = new Set();
  finishedTools = new Set();
  toolNames = new Map();

  constructor(sessionId, cwd, settings) {
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.settings = isRecord(settings) ? settings : {};
  }
}

function requireSessionId(params) {
  if (!nonEmpty(params?.sessionId)) throw new RpcError(RPC.INVALID_PARAMS, 'sessionId is required');
  return params.sessionId;
}

function requireCwd(params) {
  if (!nonEmpty(params?.cwd) || !isAbsolute(params.cwd)) {
    throw new RpcError(RPC.INVALID_PARAMS, 'cwd must be an absolute path');
  }
  return params.cwd;
}

/** A streamed piece may be nothing but spaces or newlines, which are part of the text. */
const isChunk = (value) => typeof value === 'string' && value.length > 0;
const workspaceRef = (cwd) => ({ workspacePath: cwd, workspaceKey: cwd });
/** mcpServers are already rebuilt by toZcodeMcpServers, so equal bindings serialize equally. */
const bindingOf = (cwd, mcpServers) => JSON.stringify({ cwd, mcpServers });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ZcodeAcpBridge {
  #options;
  #log;
  #version;
  #exit;
  /** @type {NdjsonPeer} */
  #acp;
  #server;
  /** The app-server process from the moment it is spawned; #server is set once it is usable. */
  #serverProcess;
  #serverStarting;
  #located;
  #setupHint;
  #boundToOneKey = false;
  #providerConfigFile;
  /** Open sessions; a session is added only once it is resumed/created and subscribed. */
  /** @type {Map<string, SessionState>} */
  #sessions = new Map();
  /** Per session id: the tail of its queued resume/close operations. */
  /** @type {Map<string, Promise<unknown>>} */
  #lifecycles = new Map();
  #shuttingDown = false;

  /**
   * @param {object} config
   * @param {object} config.options parsed CLI options (see bin/zcode-acp.mjs)
   * @param {import('node:stream').Readable} config.input ACP client -> bridge
   * @param {import('node:stream').Writable} config.output bridge -> ACP client (protocol only)
   * @param {(line: string) => void} config.log diagnostics (stderr)
   * @param {string} config.version
   * @param {(code: number) => void} [config.exit]
   */
  constructor({ options, input, output, log, version, exit }) {
    this.#options = options;
    this.#log = log;
    this.#version = version;
    this.#exit = exit ?? ((code) => process.exit(code));
    this.#acp = new NdjsonPeer({
      readable: input,
      writable: output,
      dialect: 'acp',
      label: 'ACP client',
      idPrefix: 'zcode-acp-',
      log,
      onRequest: (method, params) => this.#onAcpRequest(method, params),
      onNotification: (method, params) => this.#onAcpNotification(method, params),
    });
    this.#acp.onClose((reason) => {
      this.#log(`ACP client disconnected (${reason}); shutting down`);
      void this.shutdown(0);
    });
  }

  get #deniedTools() {
    return this.#options.deniedTools ?? map.DEFAULT_DENIED_TOOLS;
  }

  // ─── ACP side ───────────────────────────────────────────────────────────────

  async #onAcpRequest(method, params) {
    switch (method) {
      case 'initialize':
        return this.#initialize();
      case 'session/new':
        return this.#newSession(params);
      case 'session/resume':
      case 'session/load': // loadSession is not advertised; treat a direct call as resume without replay
        return this.#resumeSession(params);
      case 'session/close':
        return this.#closeSession(params);
      case 'session/prompt':
        return this.#prompt(params);
      case 'session/set_mode':
        return this.#setMode(params);
      case 'session/set_config_option':
        return this.#setConfigOption(params);
      case 'session/set_model':
        return this.#setModel(params);
      case 'authenticate':
        throw new RpcError(RPC.METHOD_NOT_FOUND, 'zcode-acp has no interactive login; configure the provider API key instead');
      default:
        throw new RpcError(RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  #onAcpNotification(method, params) {
    if (method === 'session/cancel') this.#cancel(params);
  }

  #update(session, update) {
    this.#acp.notify('session/update', { sessionId: session.sessionId, update });
  }

  async #initialize() {
    await this.#ensureServer();
    return {
      protocolVersion: 1,
      agentInfo: { name: 'zcode-acp', title: 'ZCode (zcode-acp)', version: this.#version },
      authMethods: [],
      agentCapabilities: {
        loadSession: false,
        sessionCapabilities: { resume: {}, close: {} },
        mcpCapabilities: { http: true, sse: true },
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        _meta: { zcode: { appVersion: this.#located?.appVersion ?? null, protocol: ZCODE_PROTOCOL } },
      },
    };
  }

  async #newSession(params) {
    const server = await this.#ensureServer();
    const cwd = requireCwd(params);
    const mcpServers = map.toZcodeMcpServers(params?.mcpServers);
    if (this.#setupHint) throw new RpcError(RPC.INTERNAL, `zcode-acp is not configured: ${this.#setupHint}`);
    const snapshot = await server.peer.request(
      'session/create',
      {
        workspace: workspaceRef(cwd),
        mode: this.#options.mode ?? 'build',
        mcpServers,
        titleGenerationEnabled: false,
        ...(this.#deniedTools.length ? { toolDenylist: [...this.#deniedTools] } : {}),
      },
      { timeoutMs: SESSION_TIMEOUT_MS },
    );
    this.#assertProtocol(snapshot);
    const sessionId = snapshot?.session?.sessionId;
    if (!nonEmpty(sessionId)) throw new RpcError(RPC.INTERNAL, 'ZCode session/create returned no sessionId');
    const session = new SessionState(sessionId, cwd, snapshot.settings);
    if (!session.settings.model?.available?.length) {
      await this.#closeZcodeSession(sessionId);
      throw new RpcError(
        RPC.INTERNAL,
        'ZCode reports no usable model for the configured provider; check --provider-template / --base-url / --models',
      );
    }
    return this.#register(session, cwd, mcpServers);
  }

  /**
   * Resume and close of one session run one after another: a close still in flight would
   * otherwise make a same-binding resume report a session that is about to disappear.
   */
  #inLifecycle(sessionId, operation) {
    const previous = this.#lifecycles.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(operation);
    this.#lifecycles.set(sessionId, run);
    const release = () => {
      if (this.#lifecycles.get(sessionId) === run) this.#lifecycles.delete(sessionId);
    };
    run.then(release, release);
    return run;
  }

  /**
   * Subscribe (without it ZCode emits no events), then make the session known. A session
   * that cannot be subscribed is closed again, so "not in #sessions" keeps meaning "not
   * open in ZCode" and a retry really reopens it.
   */
  async #register(session, cwd, mcpServers) {
    try {
      await this.#subscribe(session);
    } catch (error) {
      await this.#closeZcodeSession(session.sessionId);
      throw error;
    }
    session.binding = bindingOf(cwd, mcpServers);
    session.connectingMcpServers = mcpServers.map((server) => server.name);
    this.#sessions.set(session.sessionId, session);
    return this.#sessionResult(session);
  }

  #resumeSession(params) {
    const sessionId = requireSessionId(params);
    return this.#inLifecycle(sessionId, () => this.#resumeSessionNow(sessionId, params));
  }

  async #resumeSessionNow(sessionId, params) {
    const server = await this.#ensureServer();
    const cwd = requireCwd(params);
    const mcpServers = map.toZcodeMcpServers(params?.mcpServers);
    const binding = bindingOf(cwd, mcpServers);
    const open = this.#sessions.get(sessionId);
    if (open) {
      if (open.binding === binding && open.subscribed) return this.#sessionResult(open); // live with these servers
      // ZCode accepts resume on an open session but keeps its MCP processes, so a changed
      // binding (new env, credentials, cwd) would be acknowledged without taking effect.
      // Reopen the session instead; never while a prompt is using those servers.
      if (open.prompt || open.turn) {
        throw new RpcError(RPC.INVALID_REQUEST, 'Cannot change the cwd or MCP servers of a session while a prompt is running');
      }
      // Same rule as session/close: from the native close until the new subscription is in
      // place, the old entry stays registered as 'reopening' and refuses requests.
      open.state = 'reopening';
      try {
        await server.peer.request('session/close', { sessionId }, { timeoutMs: CONTROL_TIMEOUT_MS });
      } catch (error) {
        open.state = 'open'; // still open with its previous servers
        throw error instanceof RpcError ? new RpcError(error.code, error.message, map.sanitizeErrorData(error.data)) : error;
      }
    }
    try {
      const snapshot = await server.peer.request(
        'session/resume',
        {
          sessionId,
          workspace: workspaceRef(cwd),
          mcpServers,
          ...(this.#deniedTools.length ? { toolDenylist: [...this.#deniedTools] } : {}),
        },
        { timeoutMs: SESSION_TIMEOUT_MS },
      );
      try {
        this.#assertProtocol(snapshot);
      } catch (error) {
        await this.#closeZcodeSession(sessionId);
        throw error;
      }
      return await this.#register(new SessionState(sessionId, cwd, snapshot?.settings), cwd, mcpServers);
    } catch (error) {
      // The old ZCode session is closed and the new one did not come up.
      if (open && this.#sessions.get(sessionId) === open) this.#sessions.delete(sessionId);
      throw error;
    }
  }

  #sessionResult(session) {
    return {
      sessionId: session.sessionId,
      configOptions: map.buildConfigOptions(session.settings),
      modes: map.buildModes(session.settings),
    };
  }

  #closeSession(params) {
    const sessionId = requireSessionId(params);
    return this.#inLifecycle(sessionId, () => this.#closeSessionNow(sessionId));
  }

  async #closeSessionNow(sessionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) return {}; // nothing of it is open in this bridge
    session.state = 'closing'; // prompts and settings changes are refused from here on
    try {
      if (session.prompt) this.#cancel({ sessionId });
      if (session.turn) await Promise.race([session.idle, sleep(IDLE_WAIT_MS)]);
      const server = await this.#ensureServer();
      // A failed close must reach the Host (it decides whether to retire this process, which
      // may still hold the session's MCP servers); keep the session until ZCode confirms.
      await server.peer.request('session/close', { sessionId }, { timeoutMs: CONTROL_TIMEOUT_MS });
    } catch (error) {
      session.state = 'open';
      throw error instanceof RpcError ? new RpcError(error.code, error.message, map.sanitizeErrorData(error.data)) : error;
    }
    this.#sessions.delete(sessionId);
    return {};
  }

  /** Best-effort cleanup for a session the Host never received. */
  async #closeZcodeSession(sessionId) {
    if (!this.#server) return;
    try {
      await this.#server.peer.request('session/close', { sessionId }, { timeoutMs: CONTROL_TIMEOUT_MS });
    } catch (error) {
      this.#log(`session/close ${sessionId} failed: ${error.message}`);
    }
  }

  async #prompt(params) {
    // Everything before the first await runs as soon as the request is read, so a
    // session/cancel arriving in the same stdin chunk always finds this prompt.
    const session = this.#requireSession(params);
    const { text, attachments } = map.promptToSend(params?.prompt);
    if (session.prompt) throw new RpcError(RPC.INVALID_REQUEST, 'A prompt is already running for this session');
    const request = new PromptRequest();
    session.prompt = request;
    try {
      const server = await this.#ensureServer();
      // `prompt` covers the ACP request; `idle` covers ZCode. They differ after a cancel:
      // the Host has its answer (at the latest after CANCEL_GRACE_MS) while ZCode may still be
      // winding the turn down, and a prompt sent then would be refused with -32010.
      await this.#waitIdle(session, request);
      if (request.cancelled) return { stopReason: 'cancelled' }; // never handed to ZCode
      // With the Cron tools denied for the turn, ZCode connects the session's MCP servers before the
      // first model request (up to 15s) instead of in the background. Clowder starts a new bridge per
      // turn, so otherwise no turn would begin with its MCP tools.
      const waitsForMcp = map.BLOCKING_MCP_DENYLIST.every((tool) => this.#deniedTools.includes(tool));
      const content = waitsForMcp ? text : text + map.mcpConnectingHint(session.connectingMcpServers);
      session.connectingMcpServers = [];
      const turn = new Turn();
      request.turn = turn;
      session.turn = turn;
      session.idle = turn.ended;
      try {
        const send = {
          sessionId: session.sessionId,
          content,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(this.#deniedTools.length ? { toolDenylist: [...this.#deniedTools] } : {}),
          inputId: randomUUID(),
        };
        await server.peer.request('session/send', send, { timeoutMs: CONTROL_TIMEOUT_MS });
      } catch (error) {
        if (session.turn === turn) session.turn = undefined;
        turn.markEnded();
        throw error instanceof RpcError ? new RpcError(error.code, error.message, map.sanitizeErrorData(error.data)) : error;
      }
      return await turn.result;
    } finally {
      if (session.prompt === request) session.prompt = undefined;
    }
  }

  async #waitIdle(session, request) {
    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), IDLE_WAIT_MS);
    });
    const outcome = await Promise.race([session.idle.then(() => 'idle'), request.cancelSignal.then(() => 'cancelled'), timedOut]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      throw new RpcError(RPC.INTERNAL, 'The previous ZCode turn is still stopping; try again shortly');
    }
  }

  #cancel(params) {
    const session = this.#sessions.get(params?.sessionId);
    const request = session?.prompt;
    if (!request || request.cancelled) return;
    request.cancel();
    const turn = request.turn;
    if (!turn) return; // not handed to ZCode yet: #prompt answers `cancelled` without sending
    turn.cancelRequested = true;
    this.#server?.peer
      .request('session/stop', { sessionId: session.sessionId }, { timeoutMs: CONTROL_TIMEOUT_MS })
      .catch((error) => this.#log(`session/stop ${session.sessionId} failed: ${error.message}`));
    const timer = setTimeout(() => turn.resolve({ stopReason: 'cancelled' }), CANCEL_GRACE_MS);
    timer.unref?.();
  }

  async #setMode(params) {
    const server = await this.#ensureServer();
    const session = this.#requireSession(params);
    const modeId = params?.modeId;
    if (!map.ZCODE_MODE_IDS.includes(modeId)) {
      throw new RpcError(RPC.INVALID_PARAMS, `Unknown mode ${JSON.stringify(modeId)}; expected one of ${map.ZCODE_MODE_IDS.join(', ')}`);
    }
    const snapshot = await server.peer.request('session/setMode', { sessionId: session.sessionId, mode: modeId }, { timeoutMs: CONTROL_TIMEOUT_MS });
    this.#adoptSettings(session, snapshot);
    this.#update(session, { sessionUpdate: 'current_mode_update', currentModeId: modeId });
    return {};
  }

  async #setConfigOption(params) {
    const session = this.#requireSession(params);
    if (params?.configId === map.MODEL_CONFIG_ID) await this.#applyModel(session, params.value);
    else if (params?.configId === map.THOUGHT_CONFIG_ID) await this.#applyThoughtLevel(session, params.value);
    else throw new RpcError(RPC.INVALID_PARAMS, `Unknown config option ${JSON.stringify(params?.configId)}`);
    return { configOptions: map.buildConfigOptions(session.settings) };
  }

  async #setModel(params) {
    const session = this.#requireSession(params);
    await this.#applyModel(session, params?.modelId);
    return {};
  }

  async #applyModel(session, value) {
    const server = await this.#ensureServer();
    const available = session.settings.model?.available ?? [];
    const ref = map.resolveModelRef(value, available, {
      currentProviderId: session.settings.model?.current?.providerId,
      anyProvider: this.#boundToOneKey,
    });
    if (!ref) throw new RpcError(RPC.INVALID_PARAMS, `Unknown or ambiguous model ${JSON.stringify(value)}`);
    const model = available.find((item) => item.ref.providerId === ref.providerId && item.ref.modelId === ref.modelId);
    const level = map.reasoningLevelFor(model, session.settings.thoughtLevel?.current);
    const snapshot = await server.peer.request(
      'session/setModel',
      {
        sessionId: session.sessionId,
        model: { providerId: ref.providerId, modelId: ref.modelId, ...(level ? { options: { reasoningLevel: level } } : {}) },
        persistAsWorkspaceLastUsed: false,
      },
      { timeoutMs: CONTROL_TIMEOUT_MS },
    );
    this.#adoptSettings(session, snapshot);
  }

  async #applyThoughtLevel(session, value) {
    const server = await this.#ensureServer();
    const levels = (session.settings.thoughtLevel?.available ?? []).map((level) => level.value);
    if (!levels.includes(value)) {
      throw new RpcError(RPC.INVALID_PARAMS, `Unknown thought level ${JSON.stringify(value)}; expected one of ${levels.join(', ')}`);
    }
    const snapshot = await server.peer.request(
      'session/setThoughtLevel',
      { sessionId: session.sessionId, thoughtLevel: value, persistAsWorkspaceLastUsed: false },
      { timeoutMs: CONTROL_TIMEOUT_MS },
    );
    this.#adoptSettings(session, snapshot);
  }

  /** ZCode control methods answer with a session snapshot; keep its settings. */
  #adoptSettings(session, snapshot) {
    if (!isRecord(snapshot?.settings)) return;
    session.settings = { ...snapshot.settings, model: withoutShrinking(session.settings.model, snapshot.settings.model) };
  }

  #requireSession(params) {
    const sessionId = requireSessionId(params);
    const session = this.#sessions.get(sessionId);
    if (!session) throw new RpcError(RPC.INVALID_PARAMS, `Unknown session ${sessionId}; call session/new or session/resume first`);
    if (session.state !== 'open') {
      const pending = session.state === 'closing' ? 'session/close' : 'session/resume';
      throw new RpcError(RPC.INVALID_REQUEST, `Session ${sessionId} is ${session.state}; retry after its ${pending} completes`);
    }
    return session;
  }

  // ─── ZCode side ─────────────────────────────────────────────────────────────

  #ensureServer() {
    this.#serverStarting ??= this.#startServer().catch((error) => {
      this.#serverStarting = undefined;
      throw error;
    });
    return this.#serverStarting;
  }

  async #startServer() {
    const options = this.#options;
    const located = runtime.locateZcode({ zcodeCli: options.zcodeCli, builtinProviderConfig: options.builtinProviderConfig });
    const nodePath = options.zcodeNode ?? process.execPath;
    await runtime.assertNodeCanRunZcode(nodePath);
    if (this.#shuttingDown) throw new RpcError(RPC.CLOSED, 'zcode-acp is shutting down');
    const dataDir = runtime.prepareDataDir(options.dataDir);
    runtime.sweepStaleProviderConfigs(dataDir);
    const builtinConfig = JSON.parse(readFileSync(located.builtinProviderConfig, 'utf8'));
    const { rules, bound, missingKeySource } = runtime.collectProviderRules({ options, dataDir, builtinConfig });
    this.#boundToOneKey = bound === true;
    this.#setupHint = rules.length
      ? undefined
      : `no provider API key; add one in Clowder (Settings > Accounts > ZCode) or write it to ${missingKeySource}`;
    // Per process: ZCode re-reads this file on change, so a shared one would hand every
    // bridge on this data dir the endpoint and key of whichever started last.
    const personalPath = runtime.providerConfigPath(dataDir);
    runtime.writePrivateJson(personalPath, runtime.personalProviderConfig(rules));
    this.#providerConfigFile = personalPath;
    const env = runtime.buildZcodeEnv({ dataDir, builtinProviderConfig: located.builtinProviderConfig, personalProviderConfig: personalPath });
    const server = await runtime.startAppServer({
      nodePath,
      zcodeCli: located.zcodeCli,
      cwd: dataDir,
      env,
      log: this.#log,
      onRequest: (method, params) => this.#onZcodeRequest(method, params),
      onNotification: (method, params) => this.#onZcodeNotification(method, params),
      onSpawn: (spawned) => (this.#serverProcess = spawned),
    });
    void server.exited.then(({ code, signal }) => this.#onServerExit(code, signal));
    if (!options.keepZcodePlugins) await this.#disableZcodePlugins(server, dataDir);
    this.#server = server;
    this.#located = located;
    this.#log(
      `ZCode app-server ready (ZCode.app ${located.appVersion ?? 'unknown'}; data ${dataDir}; provider ${
        rules.map((rule) => rule.templateId ?? rule.config.api?.baseUrl).join(', ') || 'none'
      })`,
    );
    return server;
  }

  /**
   * ZCode's official plugins (document/PDF/slide viewers, site publishing, browser use...)
   * serve the desktop UI. Each adds MCP processes per session and ~20 tool schemas to every
   * model request. Disabling them only touches the bridge's private ZCode home; checked on
   * every start because ZCode updates can seed new plugins.
   */
  async #disableZcodePlugins(server, dataDir) {
    const workspace = workspaceRef(dataDir);
    try {
      const listed = await server.peer.request('plugins/list', { workspace }, { timeoutMs: CONTROL_TIMEOUT_MS });
      const enabled = (listed?.plugins ?? []).filter((plugin) => plugin?.enabled === true && plugin.source === 'official');
      for (const plugin of enabled) {
        await server.peer.request('plugins/setEnabled', { workspace, pluginId: plugin.id, enabled: false }, { timeoutMs: CONTROL_TIMEOUT_MS });
      }
      if (enabled.length) this.#log(`disabled ZCode plugins in the bridge home: ${enabled.map((plugin) => plugin.id).join(', ')}`);
    } catch (error) {
      this.#log(`could not disable ZCode plugins (${error.message}); continuing with them enabled`);
    }
  }

  #assertProtocol(snapshot) {
    const protocol = snapshot?.protocol;
    if (protocol?.name !== ZCODE_PROTOCOL.name || protocol?.version !== ZCODE_PROTOCOL.version) {
      throw new RpcError(
        RPC.INTERNAL,
        `ZCode speaks ${JSON.stringify(protocol)}, zcode-acp supports ${JSON.stringify(ZCODE_PROTOCOL)}; update zcode-acp for this ZCode version`,
      );
    }
  }

  async #subscribe(session) {
    if (session.subscribed) return;
    // Without a subscription ZCode emits no session/event at all.
    await this.#server.peer.request(
      'session/subscribe',
      { sessionId: session.sessionId, deliveryKind: DELIVERY_KIND, includeSnapshot: false },
      { timeoutMs: CONTROL_TIMEOUT_MS },
    );
    session.subscribed = true;
  }

  async #onZcodeRequest(method, params) {
    if (method === 'interaction/requestPermission') return this.#requestPermission(params);
    // Everything else (runtime preferences, reply language, official MCP auth, user input,
    // account headers) has no ACP counterpart. ZCode continues only on exactly -32601.
    throw new RpcError(RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  async #requestPermission(params) {
    const options = params?.options;
    const session = this.#sessions.get(params?.sessionId);
    if (!session) return map.denyResponse(options, 'zcode-acp: the ACP client does not own this session');
    const offered = map.mapPermissionOptions(options, { allowProjectRules: this.#options.allowProjectRules });
    if (!offered.some((entry) => entry.acp.kind.startsWith('allow'))) return map.denyResponse(options);
    this.#announceTool(session, params.toolCallId, params.toolName, params.input);
    let outcome;
    try {
      const response = await this.#acp.request('session/request_permission', {
        sessionId: session.sessionId,
        toolCall: {
          toolCallId: params.toolCallId,
          title: map.toolTitle(params.toolName, params.input),
          kind: map.toolKind(params.toolName),
          status: 'pending',
          rawInput: params.input,
        },
        options: offered.map((entry) => entry.acp),
      });
      outcome = response?.outcome;
    } catch (error) {
      this.#log(`session/request_permission failed (${error.message}); denying`);
    }
    if (outcome?.outcome === 'selected') {
      const chosen = offered.find((entry) => entry.acp.optionId === outcome.optionId);
      // ZCode validates the answer strictly; its own option response is the only safe shape.
      if (chosen) return chosen.zcode.response;
    }
    return map.denyResponse(options);
  }

  #onZcodeNotification(method, params) {
    if (this.#options.debug && (method === 'session/event' || method === 'state.updated')) {
      const label = method === 'state.updated' ? `state.updated ${params?.reason ?? ''}` : `${params?.type}${params?.payload?.kind ? `:${params.payload.kind}` : ''}`;
      this.#log(`debug <- ${label} ${JSON.stringify(map.sanitizeErrorData(params?.payload ?? params?.patch)).slice(0, 1500)}`);
    }
    if (method === 'session/event') this.#onSessionEvent(params);
    else if (method === 'state.updated') this.#onStateUpdated(params);
  }

  #onStateUpdated(params) {
    const session = this.#sessions.get(params?.sessionId);
    if (!session) return;
    const patch = params.patch;
    if (isRecord(patch)) {
      for (const key of ['mode', 'thoughtLevel', 'permission']) {
        if (isRecord(patch[key])) session.settings = { ...session.settings, [key]: patch[key] };
      }
      if (isRecord(patch.model)) {
        session.settings = { ...session.settings, model: withoutShrinking(session.settings.model, patch.model) };
      }
    }
    // The turn ends with state.updated, which follows turn.completed / turn.failed.
    if (params.reason === 'prompt_completed' || params.reason === 'prompt_failed') this.#finishTurn(session, params.reason);
  }

  #finishTurn(session, reason) {
    const turn = session.turn;
    if (!turn) return;
    session.turn = undefined;
    // Every announced tool gets a final status inside the prompt it belongs to; ZCode sends
    // none for tools cut short by a stop or a failed turn.
    if (!turn.settled) {
      const reasonText = turn.cancelRequested ? 'Cancelled' : 'The turn ended before this tool reported a result';
      for (const toolCallId of session.announcedTools) this.#finishTool(session, toolCallId, 'failed', reasonText);
    }
    session.announcedTools.clear();
    session.finishedTools.clear();
    session.toolNames.clear();
    turn.markEnded();
    if (turn.cancelRequested) {
      turn.resolve({ stopReason: 'cancelled' });
      return;
    }
    const completedReason = turn.completed ? map.stopReasonFor(turn.completed.resultType) : undefined;
    if (reason === 'prompt_completed' && !turn.failed) {
      const response = turn.completed?.response;
      if (!turn.sawText && nonEmpty(response)) {
        this.#update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: response } });
      }
      if (!turn.completed || completedReason) {
        turn.resolve({ stopReason: completedReason ?? 'end_turn' });
        return;
      }
      turn.reject(new RpcError(RPC.INTERNAL, `ZCode turn ended with ${turn.completed.resultType}`));
      return;
    }
    if (!turn.failed && completedReason === 'cancelled') {
      turn.resolve({ stopReason: 'cancelled' });
      return;
    }
    turn.reject(turn.failed ? map.turnFailedError(turn.failed) : new RpcError(RPC.INTERNAL, 'ZCode turn failed without details'));
  }

  #onSessionEvent(params) {
    const session = this.#sessions.get(params?.sessionId);
    const turn = session?.turn;
    if (!turn || turn.settled) return; // nothing to stream outside a running prompt
    const payload = params.payload ?? {};
    switch (params.type) {
      case 'model.streaming':
        this.#onStreaming(session, turn, payload);
        return;
      case 'tool.updated':
        this.#onToolUpdated(session, payload);
        return;
      case 'permission.resolved':
        // A denied tool never runs and gets no tool.updated result of its own.
        if (payload.decision === 'deny') {
          this.#finishTool(session, payload.toolCallId, 'failed', nonEmpty(payload.reason) ? payload.reason : 'Permission denied');
        }
        return;
      case 'turn.completed':
        turn.completed = payload;
        return;
      case 'turn.failed':
        turn.failed = payload;
        return;
      case 'session.updated': {
        const usage = map.usageFromModelSummary(payload);
        if (usage) this.#update(session, { sessionUpdate: 'usage_update', ...usage });
        return;
      }
      default:
    }
  }

  #onStreaming(session, turn, payload) {
    if (payload.kind === 'text_delta' && isChunk(payload.delta)) {
      turn.sawText = true;
      this.#update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload.delta } });
    } else if (payload.kind === 'reasoning_delta' && isChunk(payload.delta)) {
      this.#update(session, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: payload.delta } });
    } else if (payload.kind === 'tool_call') {
      // Announce before the tool runs so the Host's idle watchdog treats silence as tool work.
      this.#announceTool(session, payload.toolCallId, payload.toolName, payload.input);
    }
  }

  #announceTool(session, toolCallId, toolName, input) {
    if (!nonEmpty(toolCallId)) return;
    if (nonEmpty(toolName)) session.toolNames.set(toolCallId, toolName);
    if (session.announcedTools.has(toolCallId)) return;
    session.announcedTools.add(toolCallId);
    const name = session.toolNames.get(toolCallId) ?? 'tool';
    this.#update(session, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: name,
      kind: map.toolKind(name),
      status: 'pending',
      ...(input === undefined ? {} : { rawInput: input }),
      ...(map.isMcpToolName(name) ? { _meta: { is_mcp_tool_call: true } } : {}),
    });
  }

  #onToolUpdated(session, payload) {
    const toolCallId = payload.toolCallId;
    if (!nonEmpty(toolCallId)) return;
    switch (payload.kind) {
      case 'scheduled':
        this.#announceTool(session, toolCallId, payload.toolName);
        return;
      case 'started':
        this.#announceTool(session, toolCallId, payload.toolName);
        this.#update(session, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });
        return;
      case 'result':
        this.#finishTool(session, toolCallId, payload.result?.success === false ? 'failed' : 'completed', map.toolResultText(payload.result?.content));
        return;
      case 'error': {
        const error = payload.error;
        const text = map.toolResultText(isRecord(error) && typeof error.message === 'string' ? error.message : error);
        this.#finishTool(session, toolCallId, 'failed', text || 'Tool failed');
        return;
      }
      default:
    }
  }

  /** Final status for a tool call, sent at most once. */
  #finishTool(session, toolCallId, status, text) {
    if (!nonEmpty(toolCallId) || session.finishedTools.has(toolCallId)) return;
    this.#announceTool(session, toolCallId);
    session.finishedTools.add(toolCallId);
    this.#update(session, {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status,
      content: text ? [{ type: 'content', content: { type: 'text', text } }] : [],
    });
  }

  #onServerExit(code, signal) {
    if (this.#shuttingDown) return;
    const error = new RpcError(RPC.INTERNAL, `ZCode app-server exited unexpectedly (code ${code}, signal ${signal})`);
    this.#log(error.message);
    for (const session of this.#sessions.values()) {
      session.turn?.reject(error);
      session.turn?.markEnded();
    }
    // Session state lived in that process; let the Host's pool start a fresh bridge.
    void this.shutdown(1);
  }

  async shutdown(code = 0) {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;
    for (const session of this.#sessions.values()) {
      session.turn?.reject(new RpcError(RPC.CLOSED, 'zcode-acp is shutting down'));
      session.turn?.markEnded();
    }
    try {
      await runtime.stopAppServer(this.#serverProcess);
    } catch (error) {
      this.#log(`stopping app-server failed: ${error.message}`);
    }
    // The file holds the provider key; a crashed bridge's copy is swept by the next start.
    if (this.#providerConfigFile) rmSync(this.#providerConfigFile, { force: true });
    await new Promise((resolve) => setImmediate(resolve)); // let pending ACP answers go out
    this.#acp.close('shutdown');
    this.#exit(code);
  }
}
