import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { printEnvironment } from '../src/print-profile.mjs';

const helper = fileURLToPath(new URL('../src/print-helper.mjs', import.meta.url));

async function runPrint(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-print-mcp-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profileHome = join(root, 'profile');
  const runHome = join(root, 'run');
  const workspace = join(root, 'workspace');
  for (const directory of [profileHome, runHome, workspace]) await mkdir(directory, { recursive: true });
  const argvFile = join(root, 'argv.json');
  const fake = join(root, 'fake-claude.mjs');
  await writeFile(
    fake,
    `import { writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const ended = new Promise((resolve) => process.stdin.once('end', resolve));
process.stdin.resume();
await writeFile(process.env.FAKE_ARGV_FILE, JSON.stringify(args));
await ended;
const sessionId = args[args.indexOf('--session-id') + 1];
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
`,
  );
  const input = {
    profileHome,
    runHome,
    workspace,
    instructions: 'Role instructions',
    prompt: 'hello',
    model: 'claude-test',
    accountMode: 'api_key',
    readOnly: false,
    nativeSessionId: null,
    command: process.execPath,
    args: [fake],
    credentialFile: join(root, 'credential.json'),
    mcpConfiguration: {
      mcpServers: {
        'cat-cafe-collab': {
          command: process.execPath,
          args: ['collab.js'],
          env: { CAT_CAFE_CREDENTIAL_FILE: join(root, 'credential.json') },
        },
      },
    },
  };
  const inputFile = join(root, 'input.json');
  await writeFile(inputFile, JSON.stringify(input));
  const child = spawn(process.execPath, [helper, 'turn'], {
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: 'test-key',
      AGENT_ADAPTER_INPUT_FILE: inputFile,
      FAKE_ARGV_FILE: argvFile,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end('{"text":"hello"}\n');
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
  const [code] = await new Promise((resolve) => {
    child.once('close', (...args) => resolve(args));
  });
  assert.equal(code, 0, stderr);
  return { argv: JSON.parse(await readFile(argvFile, 'utf8')) };
}

test('Claude Print passes the admitted Cat Cafe MCP config', async (t) => {
  const { argv } = await runPrint(t);
  const configIndex = argv.indexOf('--mcp-config');
  assert.ok(configIndex >= 0, `--mcp-config missing from ${JSON.stringify(argv)}`);
  const configPath = argv[configIndex + 1];
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['cat-cafe-collab']);
  assert.ok(argv.includes('--strict-mcp-config'));
});

test('Claude Print strips Host Node permission flags from the CLI environment', () => {
  const env = printEnvironment(
    { accountMode: 'api_key', readOnly: false, profileHome: 'C:/profile' },
    {
      PATH: 'C:/bin',
      ANTHROPIC_API_KEY: 'test-key',
      NODE_OPTIONS: '--permission --allow-fs-read=* --allow-child-process --trace-warnings',
    },
  );
  assert.equal(env.NODE_OPTIONS, '--trace-warnings');
  assert.equal(env.ANTHROPIC_API_KEY, 'test-key');
});
