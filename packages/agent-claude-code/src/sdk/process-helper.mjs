import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { readNdjson } from '../../../acp-runtime-utils/src/ndjson.mjs';
import { nativeId, printEnvironment } from '../print-profile.mjs';

const launch = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
const exec = promisify(execFile);

async function compatibleExecutable() {
  const { stdout } = await exec(launch.command, [...launch.args, '--version'], {
    cwd: launch.workspace, windowsHide: true, timeout: 7000, maxBuffer: 8192,
  });
  const match = /^\s*(\d+)\.(\d+)\.(\d+)\s+\(Claude Code\)\s*$/.exec(stdout);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 334)));
}

async function sessionAvailable() {
  if (launch.accountMode !== 'api_key' || launch.profileSettings?.mcpSupport !== false) return false;
  if (!launch.nativeSessionId) return true;
  if (!nativeId.test(launch.nativeSessionId)) return false;
  let project = launch.workspace.replace(/[^a-zA-Z0-9]/g, '-');
  if (project.length > 200) {
    let hash = 0;
    for (let index = 0; index < launch.workspace.length; index++)
      hash = (31 * hash + launch.workspace.charCodeAt(index)) | 0;
    project = project.slice(0, 200) + '-' + Math.abs(hash).toString(36);
  }
  const path = join(launch.profileHome, 'projects', project, launch.nativeSessionId + '.jsonl');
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

async function start() {
  if (!await sessionAvailable()) throw new Error('Exact Claude Code session is unavailable');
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

  const env = {
    ...printEnvironment(launch, {
      ...process.env,
      ANTHROPIC_BASE_URL: (process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/v1\/?$/, ''),
    }),
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
  };
  const child = spawn(launch.command, [...launch.args, ...args], {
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
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  commands.pipe(child.stdin);
  try {
    const [code] = await exit;
    process.exitCode = code ?? 1;
  } finally {
    process.stdin.destroy();
    commands.destroy();
  }
}

try {
  if (process.argv[2] === 'inspect')
    process.stdout.write(JSON.stringify({ available: await sessionAvailable() && await compatibleExecutable() }) + '\n');
  else await start();
} catch {
  process.stderr.write('Claude SDK could not start the admitted process.\n');
  process.exitCode = 1;
}
