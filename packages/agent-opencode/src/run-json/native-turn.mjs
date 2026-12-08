import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { normalizeOpenCodeEvent } from './opencode-event-parser.mjs';

const exec = promisify(execFile);
const fallback = 'OpenCode stopped after a tool call and did not produce a final answer.';
const agent = {
  read: 'cat-cafe-read-only',
  finalize: 'cat-cafe-no-tool-finalizer',
};
const finalPrompt =
  'The previous OpenCode turn stopped after a tool call. Do not call any tools. Use the result already in this session to write the final answer. If the result is insufficient, state the limitation.';
const idPattern = /^ses_[a-zA-Z0-9]+$/;
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const nativePath = (path) =>
  realpath(path).then((physical) => {
    if (relative(path, physical)) throw new Error('OpenCode native data path is linked');
    return physical;
  });

async function checkNativeDirectory(path) {
  const status = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!status) return;
  if (!status.isDirectory()) throw new Error('OpenCode native data path is not a private directory');
  await nativePath(path);
}

async function history(input, dataHome, id) {
  if (!idPattern.test(id)) return 'resume_unavailable';
  const database = join(await nativePath(dataHome), 'opencode', 'opencode.db');
  if (!(await lstat(await nativePath(database))).isFile()) return 'resume_unavailable';
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000');
    const modern = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_v2'").get();
    const session = db
      .prepare(
        modern
          ? 'SELECT directory, time_updated FROM session_v2 WHERE id = ?'
          : 'SELECT directory, time_updated FROM session WHERE id = ?',
      )
      .get(id);
    if (!session || relative(input.workspace, await realpath(session.directory))) return 'resume_unavailable';
    const row = db
      .prepare(
        modern
          ? 'SELECT max(time_updated, time_busy) AS at, NULL AS completed FROM session_v2 WHERE id = ? AND time_busy IS NOT NULL AND (time_idle IS NULL OR time_idle < time_busy)'
          : "SELECT time_updated AS at, json_extract(data, '$.time.completed') AS completed FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created DESC LIMIT 1",
      )
      .get(id);
    if (row?.completed === null && Math.max(row.at, session.time_updated) >= Date.now() - 600_000)
      return 'session_busy';
  } finally {
    db.close();
  }
  const windows = process.platform === 'win32';
  const { stdout } = windows
    ? await exec(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter "Name = \'opencode.exe\'" | ForEach-Object CommandLine',
        ],
        { windowsHide: true, timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
      )
    : await exec('ps', ['-axo', 'command='], {
        timeout: 1500,
        maxBuffer: 4 * 1024 * 1024,
      });
  const flag = new RegExp('(?:^|\\s)(?:--session[ =]|-s )"?' + id + '"?(?:\\s|$)');
  return stdout
    .split('\n')
    .some(
      (line) => /(?:^|[\\/"\s])opencode(?:\.exe)?(?:["\s]|$)/i.test(line) && flag.test(line.split(/\s+--\s+/u, 1)[0]),
    )
    ? 'session_busy'
    : 'ready';
}

function managedConfiguration(programData) {
  const windows = process.platform === 'win32';
  const darwin = process.platform === 'darwin';
  const root = windows
    ? programData && join(programData, 'opencode')
    : darwin
      ? '/Library/Application Support/opencode'
      : '/etc/opencode';
  if (root && ['opencode.json', 'opencode.jsonc'].some((name) => existsSync(join(root, name)))) return true;
  if (!darwin) return false;
  const preferences = '/Library/Managed Preferences';
  const name = 'ai.opencode.managed.plist';
  return existsSync(join(preferences, name)) || existsSync(join(preferences, userInfo().username, name));
}

function restrictions(input, selected) {
  const tools = selected === agent.read ? ['read', 'glob', 'grep'] : [];
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    ...tools.map((action) => ({ action, resource: '*', effect: 'allow' })),
  ];
  return {
    XDG_CONFIG_HOME: join(input.runHome, 'restricted'),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      default_agent: selected,
      permissions,
      agents: { [selected]: { mode: 'primary', permissions } },
      formatter: false,
      snapshots: false,
      policies: [
        ...['mcp', 'skill', 'plugin', 'tool'].map((kind) => ({
          action: kind + '.use',
          resource: '*',
          effect: 'deny',
        })),
        {
          action: 'plugin.use',
          resource: 'opencode.provider.*',
          effect: 'allow',
        },
        ...tools.map((tool) => ({
          action: 'tool.use',
          resource: tool + ':*',
          effect: 'allow',
        })),
      ],
    }),
  };
}

async function run(input, env, selected, expected, prompt, images) {
  const args = [
    ...input.args,
    'run',
    '--standalone',
    ...(selected ? ['--agent', selected] : []),
    ...(expected ? ['--session', expected] : []),
    ...(input.model ? ['-m', input.model] : []),
    '--format',
    'json',
    ...(selected ? [] : ['--auto']),
    ...images.flatMap((path) => ['--file', path]),
    '--',
    prompt,
  ];
  const child = spawn(input.command, args, {
    cwd: input.workspace,
    env: { ...env, ...(selected ? restrictions(input, selected) : {}) },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  void closed.catch(() => {});
  let bound;
  let trailingTool = false;
  let failed = false;
  let answer = '';
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    const event = normalizeOpenCodeEvent(frame);
    const observed = frame.sessionID;
    if (
      event.kind === 'error' ||
      (selected === agent.finalize && event.kind === 'tool') ||
      (observed && (!idPattern.test(observed) || ((bound ?? expected) && observed !== (bound ?? expected))))
    ) {
      failed = true;
      child.kill();
      break;
    }
    bound ??= observed;
    if (event.kind === 'tool') trailingTool = true;
    if (event.kind === 'text' && event.text.trim()) trailingTool = false;
    if (selected === agent.finalize) {
      if (event.kind === 'text') answer += event.text;
    } else send(frame);
  }
  const [code, signal] = await closed;
  return {
    ok: !failed && code === 0 && signal === null && Boolean(bound),
    bound,
    trailingTool,
    answer,
  };
}

async function main(input) {
  const [mode] = process.argv.slice(2);
  const configuredData = input.nativeEnvironment?.CAT_CAFE_OPENCODE_DATA_HOME ?? input.nativeEnvironment?.XDG_DATA_HOME;
  let dataHome = await nativePath(configuredData ?? input.hostHome);
  for (const part of configuredData ? [] : ['.local', 'share']) {
    dataHome = join(dataHome, part);
    await checkNativeDirectory(dataHome);
  }
  await checkNativeDirectory(join(dataHome, 'opencode'));
  const env = {
    ...process.env,
    HOME: input.hostHome,
    USERPROFILE: input.hostHome,
    XDG_DATA_HOME: dataHome,
  };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  if (input.nativeSessionId) {
    const status = await history(input, dataHome, input.nativeSessionId).catch(() => 'resume_unavailable');
    if (status !== 'ready') return send({ type: 'opencode_launch_error', code: status });
  }
  if (mode === 'check') return send({ type: 'opencode_resume_ready' });
  const managed = managedConfiguration(input.nativeEnvironment?.PROGRAMDATA);
  if (managed && input.readOnly) return send({ type: 'opencode_launch_error', code: 'opencode_managed_permission' });
  const [version, help] = await Promise.all([
    exec(input.command, [...input.args, '--version'], {
      env,
      windowsHide: true,
      timeout: 10_000,
    }),
    exec(input.command, [...input.args, 'run', '--help'], {
      env,
      windowsHide: true,
      timeout: 10_000,
    }),
  ]);
  const release = /^opencode v(\d+)\.(\d+)\.(\d+)\s*$/im.exec(version.stdout + '\n' + version.stderr);
  const compatible =
    release &&
    (Number(release[1]) > 2 ||
      (Number(release[1]) === 2 && (Number(release[2]) > 4 || (Number(release[2]) === 4 && Number(release[3]) >= 3))));
  const helpText = help.stdout + '\n' + help.stderr;
  if (
    !compatible ||
    !/(?:^|\s)--standalone(?=\s|[=,]|$)/m.test(helpText) ||
    (!input.readOnly && !/(?:^|\s)--auto(?=\s|[=,]|$)/m.test(helpText))
  )
    return send({
      type: 'opencode_launch_error',
      code: 'opencode_native_failed',
    });
  const instructionsPath = join(input.runHome, 'instructions.md');
  const note = input.workspaceInstructions ?? '';
  const instructions = note ? input.instructions + '\n\n' + note : input.instructions;
  await writeFile(instructionsPath, instructions, { mode: 0o600, flag: 'wx' });
  const configPath = join(input.runHome, 'opencode.json');
  await writeFile(
    configPath,
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      instructions: [instructionsPath],
      ...(input.secretHook ? { plugin: [pathToFileURL(input.secretHook).href] } : {}),
    }),
    { mode: 0o600, flag: 'wx' },
  );
  env.OPENCODE_CONFIG = configPath;
  send({ type: 'opencode_prepared_input', instructions });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const delivery = await lines[Symbol.asyncIterator]().next();
  lines.close();
  if (delivery.done || JSON.parse(delivery.value).prompt !== input.prompt) return;
  const images = input.messageImagePaths ?? [];
  const primary = await run(
    input,
    env,
    input.readOnly ? agent.read : undefined,
    input.nativeSessionId,
    input.prompt,
    images,
  );
  if (!primary.ok)
    return send({
      type: 'opencode_launch_error',
      code: input.nativeSessionId && !primary.bound ? 'resume_unavailable' : 'opencode_native_failed',
    });
  if (!primary.trailingTool) return;
  const ready = await history(input, dataHome, primary.bound).catch(() => 'resume_unavailable');
  const answer =
    !managed && ready === 'ready'
      ? await run(input, env, agent.finalize, primary.bound, finalPrompt, []).catch(() => undefined)
      : undefined;
  send({
    type: 'opencode_recovery_answer',
    text: answer?.ok && answer.answer.trim() ? answer.answer : fallback,
  });
}

const input = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
await main(input).catch(() => send({ type: 'opencode_launch_error', code: 'opencode_native_failed' }));
