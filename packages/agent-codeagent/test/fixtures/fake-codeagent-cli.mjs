#!/usr/bin/env node
// Minimal `codeagent --print` stand-in. It exposes the 1.2616 option set and a reduced
// 1.2605 option set so the plugin's `--help` based argument trimming can be exercised.
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';

const VERSION = process.env.FAKE_CODEAGENT_CLI_VERSION || '1.2616.0';
const legacy = process.env.FAKE_CODEAGENT_CLI_LEGACY === '1';
const noAuthCommand = process.env.FAKE_CODEAGENT_CLI_NO_AUTH === '1';
const bareMode = process.env.FAKE_CODEAGENT_CLI_BARE_MODE || 'supported';

const FULL_OPTIONS = [
  '  --acp                               Use ACP to serve editor clients',
  '  -p, --print                          Print response and exit',
  '  --verbose                            Enable verbose logging',
  '  --output-format <format>             Output format (text, json, stream-json)',
  '  --include-partial-messages           Include partial message events',
  '  --disable-update                     Disable update checks',
  '  --skip-safe-check                    Skip the safe-mode check',
  '  --permission-mode <mode>             Permission mode',
  '  --model <model>                      Model to use',
  '  --effort <level>                     Reasoning effort',
  '  --append-system-prompt-file <file>   Append a system prompt file',
  '  --mcp-config <configs...>            Load MCP servers from JSON files',
  '  --strict-mcp-config                  Only use servers from --mcp-config',
  '  --tools <tools>                      Restrict the available tools',
  '  --session-id <uuid>                  Use a specific session ID',
  '  -r, --resume [sessionId]             Resume a session',
  '  --add-dir <directory>                Additional working directory',
];
const BARE_LINES = {
  supported: ['  --bare                               Skip hooks, LSP, and plugin sync'],
  'no-sync': ['  --bare                               Skip hooks and LSP'],
  auth: [
    '  --bare                               Skip hooks, LSP, and plugin sync. OAuth and credentials are not supported.',
  ],
  'api-key': ['  --bare                               Skip plugin sync (API key only)'],
  mcp: ['  --bare                               Skip hooks, LSP, and plugin sync; MCP servers are disabled.'],
  other: [
    '  --bare-mode                          Skip hooks, LSP, and plugin sync',
    '  --no-plugin-sync                     Skip plugin sync',
  ],
  incomplete: ['  --bare                               Skip hooks, LSP, and plugin sync'],
  prose: [],
  none: [],
};

function buildFullHelp() {
  const options = bareMode === 'incomplete'
    ? FULL_OPTIONS.filter((line) => !line.includes('--model'))
    : FULL_OPTIONS;
  const lines = ['Usage: codeagent [options]', '', 'Options:', ...options, ...(BARE_LINES[bareMode] ?? [])];
  if (bareMode === 'prose') {
    lines.push('', 'Examples:', '  Use --bare to skip hooks, LSP, and plugin sync');
  }
  if (!noAuthCommand) lines.push('', 'Commands:', '  auth                                 Show authentication status');
  return lines.join('\n');
}

const FULL_HELP = buildFullHelp();

const LEGACY_HELP = [
  'Usage: codeagent [options]',
  '',
  'Options:',
  '  -p, --print                          Print response and exit',
  '  --verbose                            Enable verbose logging',
  '  --output-format <format>             Output format (text, json, stream-json)',
  '  --permission-mode <mode>             Permission mode',
  '  --model <model>                      Model to use',
  '  --append-system-prompt-file <file>   Append a system prompt file',
  '  --tools <tools>                      Restrict the available tools',
  '  --session-id <uuid>                  Use a specific session ID',
  '  -r, --resume [sessionId]             Resume a session',
].join('\n');

const FULL_ARITY = {
  '--bare': 0,
  '--print': 0,
  '--verbose': 0,
  '--output-format': 1,
  '--include-partial-messages': 0,
  '--disable-update': 0,
  '--skip-safe-check': 0,
  '--permission-mode': 1,
  '--model': 1,
  '--effort': 1,
  '--append-system-prompt-file': 1,
  '--mcp-config': 'many',
  '--strict-mcp-config': 0,
  '--tools': 1,
  '--session-id': 1,
  '--resume': 'optional',
  '--add-dir': 1,
};

const LEGACY_ARITY = {
  '--print': 0,
  '--verbose': 0,
  '--output-format': 1,
  '--permission-mode': 1,
  '--model': 1,
  '--append-system-prompt-file': 1,
  '--tools': 1,
  '--session-id': 1,
  '--resume': 'optional',
};

const argv = process.argv.slice(2);

if (argv.length === 1 && argv[0] === '--version') {
  process.stdout.write(VERSION + '\n');
  process.exit(0);
}
if (argv.length === 1 && argv[0] === '--help') {
  if (process.env.FAKE_CODEAGENT_CLI_HELP_FAIL === '1') process.exit(1);
  process.stdout.write((legacy ? LEGACY_HELP : FULL_HELP) + '\n');
  process.exit(0);
}

if (argv.length === 2 && argv[0] === 'models' && argv[1] === '-v') {
  if (!process.env.FAKE_CODEAGENT_MODELS) process.exit(1);
  process.stdout.write(process.env.FAKE_CODEAGENT_MODELS);
  process.exit(0);
}

// The read-only login probe uses exactly `auth status`; no prompt or free-form input is passed.
if (argv.length === 2 && argv[0] === 'auth' && argv[1] === 'status') {
  if (process.env.FAKE_CODEAGENT_CLI_AUTH_LOG) {
    appendFileSync(process.env.FAKE_CODEAGENT_CLI_AUTH_LOG, JSON.stringify(argv) + '\n');
  }
  if (legacy || noAuthCommand) violation('auth status was invoked without a declared command');
  const mode = process.env.FAKE_CODEAGENT_CLI_AUTH || 'logged-in';
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  const sensitive = 'fixture-auth-sensitive-detail';
  if (mode === 'logged-in') {
    emit({ loggedIn: true, account: sensitive });
    process.exit(0);
  }
  if (mode === 'logged-out') {
    emit({ loggedIn: false, account: sensitive });
    process.exit(0);
  }
  if (mode === 'logged-out-exit1') {
    emit({ loggedIn: false, account: sensitive });
    process.stderr.write(`fixture auth stderr: ${sensitive}\n`);
    process.exit(1);
  }
  if (mode === 'invalid') {
    emit({ loggedIn: 'false', account: sensitive });
    process.exit(0);
  }
  if (mode === 'false-exit2' || mode === 'true-exit1') {
    emit({ loggedIn: mode === 'true-exit1', account: sensitive });
    process.exit(mode === 'true-exit1' ? 1 : 2);
  }
  if (mode === 'malformed' || mode === 'help') {
    process.stdout.write(mode === 'help' ? FULL_HELP + '\n' : sensitive + '\n');
    process.exit(0);
  }
  if (mode === 'error') {
    process.stderr.write(`fixture auth stderr: ${sensitive}\n`);
    process.exit(2);
  }
  if (mode === 'timeout') {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  violation(`unknown auth fixture mode ${mode}`);
}

function violation(message) {
  process.stderr.write(`fake-codeagent-cli violation: ${message}\n`);
  process.exit(3);
}

function inside(parent, child) {
  if (!parent || !child) return false;
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function parseArgs(input) {
  const allowed = legacy ? LEGACY_ARITY : FULL_ARITY;
  const parsed = { flags: new Set(), values: {} };
  for (let index = 0; index < input.length; index++) {
    const raw = input[index];
    let flag = raw;
    let inline;
    const equals = raw.startsWith('--') ? raw.indexOf('=') : -1;
    if (equals > 0) {
      flag = raw.slice(0, equals);
      inline = raw.slice(equals + 1);
    }
    if (flag === '-p') flag = '--print';
    if (flag === '-r') flag = '--resume';
    if (!Object.hasOwn(allowed, flag)) violation(`unknown option ${raw}`);
    const arity = allowed[flag];
    parsed.flags.add(flag);
    if (arity === 0) continue;
    if (arity === 'optional') {
      parsed.values[flag] =
        inline ??
        (index + 1 < input.length && !String(input[index + 1]).startsWith('-') ? input[++index] : undefined);
      continue;
    }
    if (inline !== undefined) {
      parsed.values[flag] = inline;
      continue;
    }
    if (arity === 'many') {
      const list = [];
      while (index + 1 < input.length && !String(input[index + 1]).startsWith('-')) list.push(input[++index]);
      parsed.values[flag] = list;
      continue;
    }
    parsed.values[flag] = input[++index];
  }
  return parsed;
}

if (!argv.includes('--print') && !argv.includes('-p')) violation('print mode was not requested');
const parsed = parseArgs(argv);
const argsLog = process.env.FAKE_CODEAGENT_CLI_ARGS_LOG;
if (argsLog) appendFileSync(argsLog, JSON.stringify(argv) + '\n');
if (process.env.FAKE_CODEAGENT_CLI_PID_LOG) {
  appendFileSync(process.env.FAKE_CODEAGENT_CLI_PID_LOG, process.pid + '\n');
}
if (process.env.FAKE_CODEAGENT_CLI_EXPECT_BARE === '1' && !parsed.flags.has('--bare')) {
  violation('missing --bare');
}
if (process.env.FAKE_CODEAGENT_CLI_EXPECT_NO_BARE === '1' && parsed.flags.has('--bare')) {
  violation('unexpected --bare');
}

if (process.env.FAKE_CODEAGENT_CLI_EXPECT_CHILD_ENV === '1') {
  if (process.env.AGENT_ADAPTER_INPUT_FILE) violation('adapter descriptor leaked into the CLI');
  const home = process.env.FAKE_CODEAGENT_CLI_EXPECT_HOME;
  if (!home || process.env.HOME !== home || process.env.USERPROFILE !== home) {
    violation('CLI profile home drifted from the host home');
  }
  const configDir = process.env.FAKE_CODEAGENT_CLI_EXPECT_CONFIG_DIR;
  if (!configDir || process.env.CODEAGENT3_CONFIG_DIR !== configDir) {
    violation('CLI config directory drifted');
  }
  if (process.env.NODE_OPTIONS !== '--no-warnings') violation('CLI node options drifted');
}

if (process.env.FAKE_CODEAGENT_CLI_EXPECT_PROFILE_CACHES === '1') {
  const home = process.env.FAKE_CODEAGENT_CLI_EXPECT_HOME;
  if (!home) violation('missing expected host profile home');
  const expected = {
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
  if (process.platform === 'win32') {
    expected.APPDATA = join(home, 'AppData', 'Roaming');
    expected.LOCALAPPDATA = join(home, 'AppData', 'Local');
  }
  const scratch = process.env.FAKE_CODEAGENT_CLI_EXPECT_SCRATCH_HOME;
  for (const [key, value] of Object.entries(expected)) {
    // The helper profile's temporary caches must not leak into the CLI child.
    if (process.env[key] !== value) violation(`${key} drifted from the host profile`);
    if (scratch && inside(scratch, process.env[key])) violation(`${key} still points into the helper profile`);
  }
}

if (process.env.FAKE_CODEAGENT_CLI_EXPECT_MCP !== undefined) {
  const expected = JSON.parse(process.env.FAKE_CODEAGENT_CLI_EXPECT_MCP);
  const configs = parsed.values['--mcp-config'];
  if (!Array.isArray(configs) || configs.length !== 1) violation('missing --mcp-config');
  if (!parsed.flags.has('--strict-mcp-config')) violation('missing --strict-mcp-config');
  const loaded = JSON.parse(readFileSync(configs[0], 'utf8'));
  const names = Object.keys(loaded?.mcpServers ?? {}).sort();
  if (JSON.stringify(names) !== JSON.stringify([...expected].sort())) {
    violation(`mcp servers mismatch: ${JSON.stringify(names)}`);
  }
}
if (process.env.FAKE_CODEAGENT_CLI_EXPECT_READONLY === '1') {
  if (parsed.values['--permission-mode'] !== 'plan') violation('permission mode is not plan');
  if (parsed.values['--tools'] !== '') violation('--tools is not empty');
  if (!parsed.flags.has('--strict-mcp-config')) violation('missing --strict-mcp-config');
  if (parsed.flags.has('--mcp-config')) violation('read-only turn passed --mcp-config');
}
if (process.env.FAKE_CODEAGENT_CLI_EXPECT_ADD_DIR === '1') {
  const directory = parsed.values['--add-dir'];
  if (typeof directory !== 'string' || !directory) violation('missing --add-dir');
}
if (process.env.FAKE_CODEAGENT_CLI_EXPECT_APPEND !== undefined) {
  const expected = process.env.FAKE_CODEAGENT_CLI_EXPECT_APPEND;
  const file = parsed.values['--append-system-prompt-file'];
  const inline = parsed.values['--append-system-prompt'];
  const actual = file ? readFileSync(file, 'utf8') : inline;
  if (actual !== expected) violation(`append prompt mismatch: ${JSON.stringify(actual)}`);
}

const prompt = await new Promise((resolve, reject) => {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    text += chunk;
  });
  process.stdin.on('end', () => resolve(text));
  process.stdin.on('error', reject);
});

const sessionId =
  parsed.values['--session-id'] ||
  parsed.values['--resume'] ||
  `fixture-${Date.now().toString(36)}`;
const write = (value) => process.stdout.write(JSON.stringify(value) + '\n');

const failure = process.env.FAKE_CODEAGENT_CLI_FAILURE;
if (failure === 'extension' || failure === 'warning') {
  console.log('npm 插件下载中: fixture-package (user extensions config)');
  console.log('npm 插件下载失败: Authentication required. fixture-sensitive-detail');
  if (failure === 'extension') process.exit(1);
}
if (failure === 'plain-warning') {
  console.log('npm 插件下载失败: Authentication required. fixture-sensitive-detail');
  console.log('legacy answer after warning');
  process.exit(0);
}
if (failure === 'plain-failure') {
  console.log('npm 插件下载失败: Authentication required. fixture-sensitive-detail');
  console.log('Authentication required');
  console.log('    at node_modules/fixture/index.js:1:1');
  console.log('npm ERR! code E401');
  process.exit(0);
}
if (failure === 'plain-npm-error') {
  console.log('npm ERR! code E401');
  console.log('npm error code E403');
  console.log('Authentication required');
  console.log('    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1');
  process.exit(0);
}
if (failure === 'plain-exit') {
  console.log('partial answer');
  process.exit(7);
}
if (failure === 'auth-stdout') {
  console.log("Authentication required. Please run 'codeagentcli auth login'");
  process.exit(1);
}
if (failure === 'auth-stderr') {
  process.stderr.write("Authentication required. Please run 'codeagent auth login'\n");
  process.exit(1);
}
if (failure === 'auth-stderr-chunked') {
  process.stderr.write('Authentication required. Please run ');
  await new Promise((resolve) => setTimeout(resolve, 25));
  process.stderr.write("'codeagentcli auth login'\n");
  process.exit(1);
}
if (failure === 'auth-lone') {
  console.log('Authentication required');
  process.exit(1);
}
if (failure === 'bare-exit') {
  process.exit(1);
}
if (failure === 'auth-warning-success') {
  process.stderr.write("Authentication required. Please run 'codeagentcli auth login'\n");
  console.log('ordinary answer');
  process.exit(0);
}
if (failure === 'auth-success-prose') {
  write({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model: 'fixture-model',
  });
  write({
    type: 'result',
    session_id: sessionId,
    num_turns: 1,
    subtype: 'success',
    is_error: false,
    result: "Authentication required. Please run 'codeagentcli auth login'",
  });
  process.exit(0);
}
if (failure === 'external-model-blocked-stderr') {
  process.stderr.write('部门已启用外部模型管控，');
  await new Promise((resolve) => setTimeout(resolve, 25));
  process.stderr.write('外部模型不可用。fixture-sensitive-detail\n');
  process.exit(1);
}
if (failure === 'policy-early' || failure === 'policy-initialized') {
  if (failure === 'policy-initialized') write({ type: 'system', subtype: 'init', session_id: sessionId });
  write({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: '部门已启用外部模型管控，外部模型不可用。fixture-sensitive-detail',
  });
  process.exit(1);
}
if (failure === 'external-model-blocked-result') {
  write({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' });
  write({
    type: 'result',
    session_id: sessionId,
    num_turns: 1,
    subtype: 'error_during_execution',
    is_error: true,
    result: '部门已启用外部模型管控，外部模型不可用。fixture-sensitive-detail',
  });
  process.exit(1);
}
if (failure === 'result-auth') {
  write({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' });
  write({
    type: 'result',
    session_id: sessionId,
    num_turns: 1,
    subtype: 'error_during_execution',
    is_error: true,
    result:
      "Authentication required. Please run 'codeagent auth login'. fixture-sensitive-detail",
  });
  process.exit(1);
}
if (failure === 'truncated' || failure === 'exit') {
  write({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' });
  write({ type: 'assistant', session_id: sessionId, message: { id: 'partial', content: [{ type: 'text', text: 'Starting' }] } });
  process.exit(failure === 'exit' ? 7 : 0);
}
if (
  ['structured', 'structured-npm-raw', 'structured-clean', 'success-diagnostic', 'success-warning', 'success-exit', 'success-result-only'].includes(
    failure,
  )
) {
  write({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' });
  if (!['success-diagnostic', 'success-warning', 'success-result-only'].includes(failure)) {
    write({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'kept', content: [{ type: 'text', text: 'kept answer' }] },
    });
  }
  const receipt = { type: 'result', session_id: sessionId, num_turns: 1 };
  if (failure === 'structured') {
    write({
      ...receipt,
      subtype: 'error_during_execution',
      is_error: true,
      result:
        'npm 插件下载失败: Authentication required. fixture-sensitive-detail\n' +
        'Authentication required\n' +
        '    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1',
    });
  } else if (failure === 'structured-npm-raw') {
    write({
      ...receipt,
      subtype: 'error_during_execution',
      is_error: true,
      result:
        'npm ERR! code E401\n' +
        'npm error code E403\n' +
        'Authentication required\n' +
        '    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1',
    });
  } else if (failure === 'structured-clean') {
    write({ ...receipt, subtype: 'error_during_execution', is_error: true, result: 'fixture structured failure' });
  } else if (failure === 'success-diagnostic') {
    write({
      ...receipt,
      subtype: 'success',
      is_error: false,
      result: 'npm 插件下载失败: Authentication required. fixture-sensitive-detail',
    });
  } else if (failure === 'success-warning') {
    write({
      ...receipt,
      subtype: 'success',
      is_error: false,
      result:
        'npm 插件下载失败: Authentication required. fixture-sensitive-detail\n' +
        'Authentication required\n' +
        '    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1\n' +
        'answer after warning',
    });
  } else if (failure === 'success-result-only') {
    write({
      ...receipt,
      subtype: 'success',
      is_error: false,
      result: '## 总结\n\n- 第一项\n  - 缩进子项\n\n    保留代码缩进\n',
    });
  } else {
    write({ ...receipt, subtype: 'success', is_error: false, result: 'kept answer' });
  }
  process.exit(failure === 'success-exit' ? 7 : 0);
}

if (process.env.FAKE_CODEAGENT_CLI_SLOW === '1') {
  write({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' });
  write({
    type: 'stream_event',
    session_id: sessionId,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'slow ' } },
  });
  setInterval(() => {}, 1000);
} else if (process.env.FAKE_CODEAGENT_CLI_PLAIN === '1') {
  for (const line of ['legacy plain answer', 'second line']) process.stdout.write(line + '\n');
} else {
  write({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model: 'fixture-model',
    mcp_servers: { fixture: 'connected' },
  });
  if (!legacy) {
    write({
      type: 'stream_event',
      session_id: sessionId,
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { id: 'msg-1', model: 'fixture-model' } },
    });
    write({
      type: 'stream_event',
      session_id: sessionId,
      parent_tool_use_id: null,
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'thinking_delta', thinking: 'considering' },
      },
    });
    write({
      type: 'stream_event',
      session_id: sessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture ' } },
    });
    write({
      type: 'stream_event',
      session_id: sessionId,
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } },
    });
  }
  write({
    type: 'assistant',
    session_id: sessionId,
    message: { id: 'msg-1', model: 'fixture-model', content: [{ type: 'text', text: 'fixture answer' }] },
  });
  write({
    type: 'assistant',
    session_id: sessionId,
    message: {
      id: 'msg-1',
      content: [{ type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'fixture.txt' } }],
    },
  });
  write({
    type: 'user',
    session_id: sessionId,
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: 'tool output' }] }],
    },
  });
  write({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'fixture answer',
    session_id: sessionId,
    num_turns: 1,
    usage: {
      input_tokens: 5,
      output_tokens: 7,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
    },
  });
}
process.exitCode = 0;
