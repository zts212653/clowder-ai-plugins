import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { createAcpStdioRpc } from '../../acp-runtime-utils/src/stdio-rpc.mjs';
import { prepareOpenCodeAcpConfig } from './acp-config.mjs';
import { readOpenCodeHistory } from './history.mjs';
import { openCodeModelIdPattern } from './native-defaults.mjs';

const nativeIdPattern = /^ses_[a-zA-Z0-9]{1,196}$/;
const modelOption = (session) => session.configOptions?.find(({ id, category }) => category === 'model' || id === 'model');
const denied = { outcome: 'cancelled' };
const mimeType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const send = (event) => process.stdout.write(JSON.stringify(event) + '\n');

async function permission(input, id, request, signal) {
  if (!id || request.sessionId !== id || input.readOnly) return denied;
  const options = request.options ?? [];
  const selected = (kind) => {
    const choice = options.find((option) => option.kind === kind);
    return choice ? { outcome: 'selected', optionId: choice.optionId } : denied;
  };
  if (
    input.executionPreferences?.workspaceWriteApproval !== 'ask_user' &&
    input.profileSettings?.executionApproval !== 'ask_user'
  )
    return selected('allow_once');
  if (!input.approvalBridgeFile) return denied;
  const { url, token } = JSON.parse(await readFile(input.approvalBridgeFile, 'utf8'));
  const call = request.toolCall;
  const result = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token,
      conversationId: id,
      callId: call?.toolCallId,
      toolName: call?.title ?? call?.kind,
      args: call?.rawInput,
      cwd: input.workspace,
      choiceIds: options.map(({ kind }) => kind),
    }),
  });
  if (!result.ok) return denied;
  const decision = await result.json();
  return selected(decision.decisionId ?? (decision.approved ? 'allow_once' : 'reject_once'));
}

async function deliverFrozenPrompt(expected) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const delivery = await lines[Symbol.asyncIterator]().next();
    if (delivery.done || JSON.parse(delivery.value).prompt !== expected)
      throw new Error('OpenCode frozen input missing');
    return expected;
  } finally {
    lines.close();
  }
}

async function execute(input, mode) {
  const home = input.hostHome;
  const configuredData = input.nativeEnvironment?.CAT_CAFE_OPENCODE_DATA_HOME ?? input.nativeEnvironment?.XDG_DATA_HOME;
  const dataHome = configuredData ?? join(home, '.local', 'share');
  const configHome = input.nativeEnvironment?.XDG_CONFIG_HOME ?? join(home, '.config');
  for (const path of [
    home,
    ...(configuredData ? [] : [join(home, '.local')]),
    dataHome,
    join(dataHome, 'opencode'),
    configHome,
  ]) {
    const status = await lstat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (status && (!status.isDirectory() || relative(path, await realpath(path))))
      throw new Error('OpenCode native data path is linked');
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  env.CAT_CAFE_GUARD_NODE = process.execPath;
  const model = await prepareOpenCodeAcpConfig(input, env);
  const child = spawn(input.command, [...input.args, 'acp'], {
    cwd: input.workspace,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  let id = input.nativeSessionId;
  let prompting = false;
  let compactCommand = false;
  let started;
  let observed;
  const timeout = AbortSignal.timeout(60_000);
  const rpc = createAcpStdioRpc(
    {
      stdout: child.stdout,
      stderr: child.stderr,
      write(data) {
        return new Promise((resolve, reject) =>
          child.stdin.write(data, (error) => (error ? reject(error) : resolve())),
        );
      },
    },
    {
      closedMessage: 'OpenCode ACP child closed',
      requestError: () => new Error('OpenCode ACP rejected the request'),
      onPermission(_requestId, params, respond, close) {
        const approved =
          mode === 'turn' && prompting ? permission(input, id, params, AbortSignal.timeout(120_000)) : denied;
        void Promise.resolve(approved)
          .then(respond, () => respond(denied))
          .catch(close);
      },
      onNotification(method, params) {
        if (method !== 'session/update' || params.sessionId !== id) return;
        const update = params.update;
        if (update?.sessionUpdate === 'available_commands_update') {
          compactCommand = update.availableCommands?.some(({ name }) => name === 'compact') === true;
        }
        if (!prompting) return;
        if (mode === 'turn') send({ event: 'acp_frame', frame: { kind: 'update', update: params } });
        else if (mode === 'compact' && !observed && update?.sessionUpdate === 'session_info_update') {
          const metadata = update._meta;
          const marker = metadata?.['opencode/compaction'];
          if (
            metadata?.['opencode/child-session'] ||
            marker?.reason !== 'manual' ||
            typeof marker.messageId !== 'string' ||
            !/^[\w-]{1,128}$/.test(marker.messageId)
          )
            return;
          if (marker.status === 'started') started = marker.messageId;
          if (marker.status === 'failed' && started === marker.messageId) started = undefined;
          if (marker.status === 'completed' && started === marker.messageId) {
            observed = marker.messageId;
            send({ event: 'compaction', marker: observed });
          }
        }
      },
    },
  );
  try {
    const { agentCapabilities } = await rpc.request('initialize', { protocolVersion: 1 }, timeout);
    const exact = id;
    const params = { cwd: input.workspace, mcpServers: mode === 'turn' ? (input.acpMcpServers ?? []) : [] };
    const opened = exact
      ? await rpc.request('session/load', { ...params, sessionId: exact }, timeout)
      : await rpc.request('session/new', params, timeout);
    id = opened?.sessionId ?? (opened && exact);
    if (!nativeIdPattern.test(id ?? '') || (exact && id !== exact))
      throw new Error('OpenCode ACP exact session unavailable');
    if (mode === 'check') {
      send({ event: 'binding', nativeSessionId: id });
      return;
    }
    if (mode === 'fork') {
      if (!agentCapabilities?.sessionCapabilities?.fork) throw new Error('OpenCode ACP fork unavailable');
      const fork = await rpc.request('session/fork', { ...params, sessionId: id }, timeout);
      if (!nativeIdPattern.test(fork?.sessionId ?? '') || fork.sessionId === id)
        throw new Error('OpenCode ACP invalid fork');
      send({ event: 'fork', nativeSessionId: fork.sessionId });
      return;
    }
    if (mode === 'compact') {
      if (!compactCommand) throw new Error('OpenCode ACP compact unavailable');
      prompting = true;
      const result = await rpc.request(
        'session/prompt',
        { sessionId: id, prompt: [{ type: 'text', text: '/compact' }] },
        timeout,
      );
      prompting = false;
      if (!observed || result.stopReason !== 'end_turn') throw new Error('OpenCode ACP compaction did not complete');
      send({ event: 'compacted' });
      return;
    }
    const option = modelOption(opened);
    let sessionModel = option?.currentValue ?? opened.models?.currentModelId;
    if (model && option?.id && option.currentValue !== model) {
      const changed = await rpc
        .request('session/set_config_option', { sessionId: id, configId: option.id, value: model }, timeout)
        .catch(() => undefined);
      if (changed) sessionModel = modelOption(changed)?.currentValue;
    }
    const images = input.messageImagePaths ?? [];
    if (images.length && !agentCapabilities?.promptCapabilities?.image) {
      send({ event: 'failure', code: 'image_input_unsupported' });
      return;
    }
    const imageBlocks = await Promise.all(
      images.map(async (path) => ({
        type: 'image',
        mimeType: mimeType[extname(path).toLowerCase()],
        data: (await readFile(path)).toString('base64'),
      })),
    );
    const instructions = !exact ? input.instructions.trim() : '';
    const appendInstructions = input.systemPrompt?.trim() || undefined;
    send({
      event: 'acp_bound',
      nativeSessionId: id,
      nativeInstructions: instructions,
      appendInstructions,
      declaredServerNames: params.mcpServers.map(({ name }) => name),
      ...(typeof sessionModel === 'string' && openCodeModelIdPattern.test(sessionModel) && { sessionModel }),
    });
    const prompt = await deliverFrozenPrompt(input.prompt);
    prompting = true;
    const result = await rpc.request('session/prompt', {
      sessionId: id,
      prompt: [
        { type: 'text', text: [instructions, appendInstructions].filter(Boolean).concat(prompt).join('\n\n') },
        ...imageBlocks,
      ],
    });
    prompting = false;
    send({
      event: 'acp_frame',
      frame: {
        kind: 'terminal',
        finalResponse: true,
        stopReason: result.stopReason,
        usage: result.usage,
      },
    });
  } finally {
    if (id && prompting && !rpc.closed)
      await rpc.write({ method: 'session/cancel', params: { sessionId: id } }).catch(() => {});
    if (id && !rpc.closed) child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

const mode = process.argv[2];
const input = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
if (mode === 'history') {
  try {
    send(await readOpenCodeHistory(input));
  } catch {
    process.exitCode = 1;
  }
} else await execute(input, mode).catch(() =>
  send({
    event: 'failure',
    code: mode === 'check' ? 'resume_unavailable' : 'opencode_acp_failed',
  }),
);
