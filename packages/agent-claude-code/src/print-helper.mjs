import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { printEnvironment, printSettings, readPrintIdentity } from './print-profile.mjs';

const launch = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
const write = (value) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify(value) + '\n', (error) => error ? reject(error) : resolve());
});

async function run() {
  const identity = await readPrintIdentity(launch);
  if (process.argv[2] === 'open') {
    await write({ kind: 'identity', status: identity.status });
    return;
  }
  if (process.argv[2] !== 'turn' || identity.status !== 'ready') throw new Error('Claude identity is unavailable');
  const { runHome, readOnly, workspace, nativeSessionId, model, executionPreferences } = launch;
  const sessionId = nativeSessionId ?? randomUUID();
  const systemPath = join(runHome, 'system.txt');
  await writeFile(systemPath, launch.instructions, { mode: 0o600, flag: 'wx' });
  const env = printEnvironment(launch, process.env);
  const apiKeyMode = launch.accountMode === 'api_key';
  const sources = readOnly ? [] : apiKeyMode ? ['project', 'local'] : ['project', 'local', 'user'];
  const args = [
    '--print', '--verbose', '--output-format', 'stream-json', '--system-prompt-file', systemPath,
    '--system-prompt-snapshot', 'off', '--include-partial-messages',
    ...(model && !(apiKeyMode && env.ANTHROPIC_MODEL === model) ? ['--model', model] : []),
    '--permission-mode', readOnly ? 'plan' : 'bypassPermissions',
    ...(sources.length ? ['--setting-sources', sources.join(',')] : ['--setting-sources=']),
    ...(readOnly ? ['--tools', '', '--strict-mcp-config'] : []),
    nativeSessionId ? '--resume' : '--session-id', sessionId,
  ];
  const effort = launch.reasoningEffortOverride ?? executionPreferences?.effort;
  if (typeof effort === 'string' && /^(?:low|medium|high|xhigh|max)$/.test(effort)) args.push('--effort', effort);
  if (launch.systemPrompt) {
    const appendPath = join(runHome, 'append.txt');
    await writeFile(appendPath, launch.systemPrompt, { mode: 0o600, flag: 'wx' });
    args.push('--append-system-prompt-file', appendPath);
  }
  const settings = await printSettings(launch, sources);
  if (settings) {
    const settingsPath = join(runHome, 'settings.json');
    await writeFile(settingsPath, settings, { mode: 0o600, flag: 'wx' });
    args.push('--settings', settingsPath);
  }
  if (!readOnly && Object.keys(launch.mcpConfiguration?.mcpServers ?? {}).length) {
    const inherited = Object.fromEntries([
      'CAT_CAFE_CREDENTIAL_FILE', 'CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE', 'CAT_CAFE_NATIVE_CONNECTION_ID',
      'CAT_CAFE_INVOCATION_ID', 'CAT_CAFE_CALLBACK_TOKEN', 'CAT_CAFE_API_URL', 'CAT_CAFE_DATA_DIR',
      'ALLOWED_WORKSPACE_DIRS',
    ].map((key) => [key, '']));
    const mcpServers = Object.fromEntries(Object.entries(launch.mcpConfiguration.mcpServers).map(([name, server]) => [
      name, typeof server.command === 'string' ? { ...server, env: { ...inherited, ...server.env } } : server,
    ]));
    const mcpPath = join(runHome, 'mcp.json');
    await writeFile(mcpPath, JSON.stringify({ mcpServers }), { mode: 0o600, flag: 'wx' });
    args.push('--mcp-config', mcpPath, '--strict-mcp-config');
  }
  const images = launch.messageImagePaths ?? [];
  const promptSuffix = images.length ? '\n\n' + images.map((path) => '[Local image path: ' + path + ']').join('\n') : '';
  for (const directory of new Set(images.map((path) => dirname(path)))) args.push('--add-dir', directory);
  await write({
    kind: 'prepared',
    instructions: launch.instructions,
    ...(launch.systemPrompt && { appendInstructions: launch.systemPrompt }),
    ...(promptSuffix && { promptSuffix }),
    declaredServerNames: readOnly ? [] : Object.keys(launch.mcpConfiguration?.mcpServers ?? {}).sort(),
  });
  const input = readNdjson(process.stdin);
  const { value } = await input.next();
  await input.return();
  if (value?.text !== launch.prompt) throw new Error('Claude turn prompt is unavailable');
  const prompt = value.text + promptSuffix;
  const child = spawn(launch.command, [...launch.args, ...args], { cwd: workspace, env, windowsHide: true, shell: false });
  const exit = once(child, 'close');
  void exit.catch(() => {});
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  child.stderr.pipe(process.stderr, { end: false });
  let initialized = false;
  let completed = false;
  for await (const event of readNdjson(child.stdout)) {
    if (event?.type === 'system' && event.subtype === 'init') {
      if (event.session_id !== sessionId) throw new Error('Claude opened a different native session');
      initialized = true;
      if (!nativeSessionId) await identity.remember(sessionId);
    }
    if (event?.type === 'result') completed = event.subtype === 'success' && !event.is_error;
    await write({ kind: 'record', value: event });
  }
  const [code] = await exit;
  if (nativeSessionId && initialized && completed && code === 0) await identity.remember(sessionId);
  process.exitCode = code ?? 1;
}

try {
  await run();
} catch {
  process.stderr.write('Claude Code could not prepare or run the admitted session.\n');
  process.exitCode = 1;
}
