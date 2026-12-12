import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { readNdjson } from '../../../acp-runtime-utils/src/ndjson.mjs';
import { nativeId, printEnvironment, withCompactionHook } from '../print-profile.mjs';
import { readClaudeHistory } from './history.mjs';
import { nativeProfileInitError } from './native-profile-launch.mjs';
import { parseClaudeStableVersion, runClaudeCatalog } from './declared-catalog.mjs';
import {
  assertNativeHistoryIdle,
  prepareNativeProfileSession,
  sdkTranscriptPath,
  stageNativeSdkOptions,
} from './native-profile-session.mjs';

const launch = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
const exec = promisify(execFile);

async function compatibleExecutable() {
  const { stdout } = await exec(launch.command, [...launch.args, '--version'], {
    cwd: launch.workspace, windowsHide: true, timeout: 7000, maxBuffer: 8192,
  });
  return parseClaudeStableVersion(stdout, launch.existingProfile ? 335 : 334);
}

async function sessionAvailable() {
  if (launch.existingProfile) return Boolean(await prepareNativeProfileSession(launch));
  if (launch.accountMode !== 'api_key' || launch.profileSettings?.mcpSupport !== false) return false;
  if (!launch.nativeSessionId) return true;
  if (!nativeId.test(launch.nativeSessionId)) return false;
  const path = sdkTranscriptPath(launch.profileHome, launch.workspace, launch.nativeSessionId);
  const stat = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return Boolean(stat?.isFile() && !stat.isSymbolicLink() && await realpath(path) === path);
}

async function* addAdmittedImages(chunks) {
  if (!launch.messageImagePaths?.length) {
    yield* chunks;
    return;
  }
  const mediaType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
  const images = await Promise.all(launch.messageImagePaths.map(async (path) => ({
    type: 'image',
    source: { type: 'base64', media_type: mediaType[extname(path).toLowerCase()], data: await readFile(path, 'base64') },
  })));
  let primary = true;
  for await (const packet of readNdjson(chunks)) {
    if (primary && packet.type === 'user') {
      const content = packet.message.content;
      const text = typeof content === 'string' ? (content.trim() ? [{ type: 'text', text: content }] : []) : content;
      packet.message.content = [...text, ...images];
      primary = false;
    }
    yield Buffer.from(JSON.stringify(packet) + '\n');
  }
}

async function start(action) {
  const env = {
    ...printEnvironment(launch, {
      ...process.env,
      ANTHROPIC_BASE_URL: (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/v1\/?$/, ''),
    }),
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
  };
  let native;
  let profileOptions;
  if (launch.existingProfile) {
    env.CLAUDE_CONFIG_DIR = launch.existingProfile.path;
    native = await prepareNativeProfileSession(launch, env);
    await native.authenticate();
    if (action === 'compact' || action === 'fork') {
      if (!launch.nativeSessionId || !await compatibleExecutable())
        throw new Error('Claude native control session is unavailable');
      await assertNativeHistoryIdle(launch);
    }
    if (action === 'fork') {
      const target = launch.existingProfile.target;
      if (!target?.threadId || !target.durableSessionId) throw new Error('Claude fork target is unavailable');
      process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
      const { forkSession } = await import('@anthropic-ai/claude-agent-sdk');
      const result = await forkSession(launch.nativeSessionId, { dir: launch.workspace });
      const forkedRuntimeSessionId = result?.sessionId;
      if (!nativeId.test(forkedRuntimeSessionId) || forkedRuntimeSessionId === launch.nativeSessionId ||
          !await lstat(sdkTranscriptPath(env.CLAUDE_CONFIG_DIR, launch.workspace, forkedRuntimeSessionId)).then((entry) => entry.isFile()))
        throw new Error('Claude fork returned no new session');
      await native.bind(forkedRuntimeSessionId, target);
      process.stdout.write(JSON.stringify({ sourceRuntimeSessionId: launch.nativeSessionId, forkedRuntimeSessionId }) + '\n');
      return;
    }
    profileOptions = await stageNativeSdkOptions(launch);
    process.stdout.write(JSON.stringify({
      profileOptions,
      appendInstructions: action === 'compact' ? launch.instructions : launch.systemPrompt,
    }) + '\n');
  } else if (!await sessionAvailable()) throw new Error('Exact Claude Code session is unavailable');
  const input = process.stdin[Symbol.asyncIterator]();
  const launchLine = [];
  let size = 0;
  let remainder;
  while (remainder === undefined) {
    const { value, done } = await input.next();
    if (done) throw new Error('SDK process did not receive its launch arguments');
    const breakAt = value.indexOf(10);
    const fragment = breakAt < 0 ? value : value.subarray(0, breakAt);
    size += fragment.length;
    if (size > 128 * 1024) throw new Error('SDK process arguments exceed their byte limit');
    launchLine.push(fragment);
    if (breakAt >= 0) remainder = value.subarray(breakAt + 1);
  }
  const { args } = JSON.parse(Buffer.concat(launchLine, size).toString('utf8'));
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0')))
    throw new Error('SDK process arguments are invalid');

  const sdkArgs = native ? args.flatMap((arg, index) => {
    if (arg === '--setting-sources') return ['--setting-sources=' + native.sources];
    if (args[index - 1] === '--setting-sources') return [];
    return [arg.startsWith('--setting-sources=') ? '--setting-sources=' + native.sources : arg];
  }) : args;
  if (!native && launch.compactionHook) {
    const path = join(launch.runHome, 'compaction-settings.json');
    await writeFile(path, JSON.stringify(withCompactionHook({}, launch.compactionHook)), { flag: 'wx', mode: 0o600 });
    sdkArgs.push('--settings', path);
  }
  const child = spawn(launch.command, [...launch.args, ...sdkArgs], {
    cwd: launch.workspace,
    env,
    windowsHide: true,
    shell: false,
  });
  const remaining = (async function* () {
    if (remainder.length) yield remainder;
    for (;;) {
      const { value, done } = await input.next();
      if (done) return;
      yield value;
    }
  })();
  const commands = Readable.from(addAdmittedImages(remaining), { objectMode: false });
  const exit = once(child, 'close');
  child.stdin.on('error', () => commands.unpipe(child.stdin));
  const output = native ? (async () => {
    for await (const packet of readNdjson(child.stdout)) {
      if (packet?.type === 'system' && packet.subtype === 'init') {
        if (nativeProfileInitError(profileOptions, packet)) throw new Error('Claude initialized outside the admitted profile');
        await native.bind(packet.session_id);
      }
      await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(packet) + '\n',
        (error) => error ? reject(error) : resolve()));
    }
  })() : undefined;
  if (!output) child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  commands.pipe(child.stdin);
  try {
    const [[code]] = await Promise.all([exit, output]);
    process.exitCode = code ?? 1;
  } catch (error) {
    child.kill();
    await exit.catch(() => {});
    throw error;
  } finally {
    process.stdin.destroy();
    commands.destroy();
  }
}

try {
  if (process.argv[2] === 'catalog') {
    if (process.platform === 'win32' && (extname(launch.command).toLowerCase() !== '.exe' || launch.args.length))
      throw new Error('Claude catalog requires a direct native executable');
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    process.stdout.write(JSON.stringify(await runClaudeCatalog(launch, query)) + '\n');
  } else if (process.argv[2] === 'inspect') {
    const available = await sessionAvailable().then((session) => session ? compatibleExecutable() : false);
    process.stdout.write(JSON.stringify({ available: Boolean(available) }) + '\n');
  }
  else if (process.argv[2] === 'history') {
    const history = await readClaudeHistory(launch).catch((error) => {
      if (error.code === 'SESSION_ACTIVE_WRITER') return { blocked: error.code };
      throw error;
    });
    process.stdout.write(JSON.stringify(history) + '\n');
  }
  else await start(process.argv[2]);
} catch (error) {
  if (process.argv[2] === 'inspect' && launch.existingProfile && (
    error?.message === 'Claude native profile has no stored login' ||
    error?.message === 'Claude user settings have no subscription login'
  )) {
    process.stdout.write(JSON.stringify({ available: false, reason: 'subscription_login_required' }) + '\n');
  } else {
    process.stderr.write('Claude SDK could not start the admitted process.\n');
    process.exitCode = 1;
  }
}
