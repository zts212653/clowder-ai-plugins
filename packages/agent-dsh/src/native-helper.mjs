import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, normalize, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runDshDiagnostic } from './connection-diagnostic.mjs';
import { createDshStdioAcp, dshOpenFailure } from './stdio-acp.mjs';

const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const mimeTypes = { '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

async function prepareDesktop(input, environment) {
  const [flag, entry, profileFlag, profile, patchFlag, patchPath] = input.args;
  if (basename(input.command).toLowerCase() !== 'deepseek harness.exe' || flag !== '--expose-internals' || profileFlag !== '--profile' || profile !== 'acp' ||
      patchFlag !== '--patch' || input.args.length !== 6) throw new Error('Unrecognized saved Desktop ACP launch');
  const home = environment.DSH_HOME;
  if (!home || relative(home, dirname(await realpath(patchPath))) || !(await lstat(patchPath)).isFile())
    throw new Error('The saved Desktop ACP patch is outside the member profile');
  const patchText = await readFile(patchPath, 'utf8');
  const { parse } = await import('yaml');
  const rows = parse(patchText);
  const credential = rows.flatMap((row) => row.insert ?? []).find(({ id }) => id === 'clowder-desktop-credentials');
  const route = rows.find(({ id, config }) => id === 'acp' && config)?.config;
  const nativeScope = dirname(dirname(dirname(entry)));
  if (!credential || !route || credential.config.nativeScope !== nativeScope)
    throw new Error('The saved Desktop ACP configuration is unavailable');
  const { desktopVersion } = JSON.parse(await readFile(join(dirname(input.command), 'resources/runtime/primary-runtime/runtime.json'), 'utf8'));
  const version = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?$/i.exec(desktopVersion);
  const versionNumber = version && (Number(version[1]) * 1_000_000 + Number(version[2]) * 1_000 + Number(version[3]));
  if (!version || (versionNumber < 2002) ||
      (versionNumber === 2002 && version[4] && !/^rc\.(?:[5-9]|\d{2,})$/.test(version[4])))
    throw new Error('The saved Desktop ACP runtime is unsupported');
  const marker = '<!-- clowder-l0:' + createHash('sha256').update(input.instructions ?? '').digest('hex') + ' -->';
  const turnBridge = desktopVersion === '0.2.2-rc.5';
  const asset = (path) => pathToFileURL(path).href;
  async function stageAsset(id, source) {
    const path = join(input.runHome, id + '.mjs');
    await writeFile(path, await readFile(source), { flag: 'wx', mode: 0o600 });
    return asset(path);
  }
  const startup = [{ insert: [{
    id: 'clowder-l0-series', name: await stageAsset('l0', input.nativeAssets.l0), config: { marker, body: input.instructions ?? '' },
  }] }];
  if (desktopVersion === '0.2.3-alpha.2') {
    const origin = fileURLToPath(credential.name);
    const credentialPath = join(input.runHome, 'credentials.mjs');
    const code = (await readFile(origin, 'utf8')).replace(
      "ctx.root.set('launchEnvironment', snapshot);",
      "const { Context } = await import(pathToFileURL(join(config.nativeScope, 'cordis/lib/index.js')).href);\n  ctx[Context.root].set('launchEnvironment', snapshot);",
    );
    await writeFile(credentialPath, code, { flag: 'wx', mode: 0o600 });
    startup.push({ insert: [{ ...credential, name: asset(credentialPath) }] });
  }
  if (turnBridge) startup.push(
    { insert: [{ id: 'cat-cafe-secret-content', name: asset(input.secretHook) }] },
    { id: 'acp', disabled: true },
    { insert: [{
      id: 'clowder-dsh-turn',
      name: await stageAsset('turn-bridge', input.nativeAssets['turn-bridge']),
      inject: ['acpAppStartup', 'catCafeSecretContent', 'credentials'],
      config: { nativeScope, provider: route.provider, model: route.model },
    }] },
  );
  const patch = join(input.runHome, 'startup.patch.json');
  await writeFile(patch, JSON.stringify(startup), { flag: 'wx', mode: 0o600 });
  Object.assign(environment, {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: input.runHome, TMP: input.runHome, DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost',
  });
  return {
    args: [...input.args, '--patch', patch],
    nativeInstructions: marker + '\n' + input.instructions,
    configurationScope: createHash('sha256')
      .update(JSON.stringify(['dsh-acp-v1', input.role, home, input.workspace, desktopVersion, patchText]))
      .digest('hex'),
    turnBridge,
  };
}

async function verifyStandalone({ command, args }, diagnostic = false) {
  const selectors = [...args];
  const entry = /^node(?:\.exe)?$/i.test(basename(command)) ? selectors.shift() : command;
  const patch = selectors.length === 4 && selectors[2] === '--patch' && isAbsolute(selectors[3]);
  if (!entry || !isAbsolute(entry) || relative(entry, await realpath(entry)) ||
      !/[/\\]lib[/\\]bin\.js$/.test(entry) ||
      (selectors.length !== 2 && !(diagnostic && patch)) || selectors[0] !== '--profile' || !/^[A-Za-z0-9_-]+$/.test(selectors[1]))
    throw new Error('The saved DSH ACP launcher is unsupported');
  const manifest = JSON.parse(await readFile(join(dirname(dirname(entry)), 'package.json'), 'utf8'));
  const version = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?$/i.exec(manifest.version);
  const release = version && (Number(version[1]) * 1_000_000 + Number(version[2]) * 1_000 + Number(version[3]));
  if (manifest.name !== '@deepseek-ai/dsh' || !version || release < 2000 ||
      (release === 2000 && version[4] && !/^rc\.(?:[2-9]|\d{2,})$/.test(version[4])))
    throw new Error('The saved DSH ACP version is unsupported');
}

async function permission(input, request) {
  const options = request.options ?? [];
  const choose = (kind) => {
    const found = options.find((option) => option.kind === kind);
    return found ? { outcome: 'selected', optionId: found.optionId } : { outcome: 'cancelled' };
  };
  if (input.registeredAcp.permissionPolicy === 'deny') return choose('reject_once');
  if (input.registeredAcp.executionApproval !== 'ask_user')
    return choose(input.registeredAcp.environment.ELECTRON_RUN_AS_NODE ? 'reject_once' : 'allow_once');
  if (!input.approvalBridgeFile) return choose('reject_once');
  const { url, token } = JSON.parse(await readFile(input.approvalBridgeFile, 'utf8'));
  const call = request.toolCall;
  const result = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      token, conversationId: request.sessionId, callId: call?.toolCallId, toolName: call?.title,
      args: call?.rawInput, cwd: input.workspace, choiceIds: options.map(({ kind }) => kind),
    }),
  });
  return choose(result.ok ? ((await result.json()).decisionId ?? 'reject_once') : 'reject_once');
}

async function run(input, mode) {
  const environment = { ...process.env, ...input.registeredAcp.environment };
  delete environment.AGENT_ADAPTER_INPUT_FILE;
  const desktop = input.registeredAcp.environment.ELECTRON_RUN_AS_NODE
    ? await prepareDesktop(input, environment) : undefined;
  if (!desktop) {
    await verifyStandalone(input);
    const home = environment.DSH_HOME ?? input.nativeEnvironment?.DSH_HOME ?? (input.hostHome && join(input.hostHome, '.dsh'));
    if (home) {
      const status = await lstat(home).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (status && (!status.isDirectory() || relative(home, await realpath(home))))
        throw new Error('The saved DSH ACP home is unsafe');
      environment.DSH_HOME = home;
    }
  }
  const appendInstructions = input.systemPrompt?.trim() || undefined;
  const nativeInstructions = desktop?.nativeInstructions ?? input.instructions ?? '';
  const images = await Promise.all((input.messageImagePaths ?? []).map(async (path) => ({
    type: 'image', mimeType: mimeTypes[extname(path).toLowerCase()], data: (await readFile(path)).toString('base64'),
  })));
  const child = spawn(input.command, desktop?.args ?? input.args, {
    cwd: input.registeredAcp.cwd, env: environment, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const close = once(child, 'close');
  void close.catch(() => {});
  const acp = createDshStdioAcp({
    stdout: child.stdout, stderr: child.stderr,
    write: (chunk) => new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve())),
    async terminate() {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await close;
    },
  }, {
    cwd: input.workspace,
    configurationScope: desktop?.configurationScope ?? JSON.stringify([
      input.role, input.profileOwner?.userId, input.profileOwner?.threadId, input.workspace, input.args.at(-1),
    ]),
    turnBridge: desktop?.turnBridge,
    originalPreferences: input.originalPreferences,
    mcpServers: input.acpMcpServers,
    onPermission: (request) => permission(input, request),
    promptContent: (prompt) => [{
      type: 'text',
      text: [!desktop && nativeInstructions, appendInstructions, prompt].filter(Boolean).join('\n\n'),
    }, ...images],
  });
  let nativeSessionId;
  try {
    if (mode === 'history') {
      const selected = input.localSession.sessionId;
      const limit = input.localSession.limit;
      const seen = new Set();
      const sessions = [];
      const timeout = AbortSignal.timeout(60_000);
      let cursor;
      do {
        if (cursor) seen.add(cursor);
        const page = await acp.listSessions(cursor, timeout);
        for (const row of page.sessions) {
          if (!sessionIdPattern.test(row.sessionId) || typeof row.cwd !== 'string' ||
              (selected && row.sessionId !== selected)) continue;
          const cwd = process.platform === 'win32' && /^\/[a-z]:\//i.test(row.cwd) ? row.cwd.slice(1) : row.cwd;
          if (!isAbsolute(cwd) || cwd.split(/[/\\]/).includes('..') || relative(normalize(cwd), input.workspace)) continue;
          const updated = Date.parse(row.updatedAt ?? '');
          const item = {
            clientId: 'acp', sessionId: row.sessionId, projectPath: input.workspace,
            firstPrompt: '', turnCount: null,
            ...(Number.isFinite(updated) && updated >= 0 ? { lastActivityAt: updated } : {}),
          };
          if (selected) {
            send({ event: 'history', result: { lastActivityAt: 0, ...item } });
            return;
          }
          sessions.push(item);
        }
        cursor = page.nextCursor;
      } while (cursor && !seen.has(cursor) && (selected || sessions.length < limit));
      if (selected) throw new Error('DeepSeek Harness session is unavailable in this workspace');
      send({ event: 'history', result: { sessions: sessions.slice(0, limit), limited: Boolean(cursor) || sessions.length > limit } });
      return;
    }
    try {
      nativeSessionId = await acp.open(input.nativeSessionId, AbortSignal.timeout(180_000));
    } catch (error) {
      send({ event: 'failure', result: dshOpenFailure(input.nativeSessionId, error) });
      return;
    }
    if (images.length && !acp.acceptsImages) {
      send({ event: 'failure', result: { ok: false, code: 'failed', reason: 'image_input_unsupported' } });
      return;
    }
    send({
      event: 'ready', nativeSessionId, inputAvailable: acp.inputAvailable, nativeInstructions, appendInstructions,
      declaredServerNames: acp.declaredServerNames,
    });
    if (mode !== 'turn') return;
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const frozen = Promise.withResolvers();
    const active = new AbortController();
    const methods = {
      input: (params) => acp.input(params, active.signal),
      inspectInput: (params) => acp.inspectInput(params, active.signal),
      readConfiguration: () => acp.readConfiguration(),
      setConfiguration: (params) => acp.setConfiguration(params, active.signal),
      cancel: () => acp.cancel(),
    };
    const pump = (async () => {
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (typeof frame.prompt === 'string') {
          if (frame.prompt !== input.prompt) throw new Error('Unrecognized frozen DSH turn');
          frozen.resolve(frame.prompt);
          continue;
        }
        const method = Object.hasOwn(methods, frame.method) && methods[frame.method];
        if (method) {
          void Promise.resolve().then(() => method(frame.params)).then(
            (result) => send({ event: 'reply', id: frame.id, result }),
            () => send({ event: 'reply', id: frame.id, failed: true }),
          );
        }
      }
      frozen.reject(new Error('DSH frozen input closed'));
    })();
    void pump.catch((error) => { frozen.reject(error); active.abort(); });
    try {
      const prompt = await frozen.promise;
      for await (const frame of acp.prompt({ prompt }, active.signal)) send({ event: 'frame', frame });
      await pump;
    } finally {
      lines.close();
      process.stdin.pause();
    }
  } finally {
    await acp.release();
  }
}

const input = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
if (process.argv[2] === 'diagnostic') {
  const result = await runDshDiagnostic(input, verifyStandalone)
    .catch(() => ({ outcome: 'failed', reasonCode: 'dsh_setup_start_failed' }));
  send(result);
} else {
  await run(input, process.argv[2]).catch(() => send({
    event: 'failure', result: { ok: false, code: 'failed', reason: 'dsh_native_launch_failed' },
  }));
}
