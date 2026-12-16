import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  authLoginRequired,
  extensionDiagnostic,
  externalModelBlocked,
  stripExtensionDiagnostics,
} from '../../src/cli/adapter.mjs';
import { buildCliChildEnv } from '../../src/config.mjs';
import { helpSupportsBare } from '../../src/capabilities.mjs';
import plugin from '../../src/index.mjs';
import { createHarness, pidAlive, waitFor } from '../fixtures/harness.mjs';

const helper = fileURLToPath(new URL('../../dist/cli-helper.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/fake-codeagent-cli.mjs', import.meta.url));

const PLANS = {
  'cli-detect': 'detect',
  'cli-catalog': 'catalog',
  'cli-open': 'check',
  'cli-open-read-only': 'check',
  'cli-turn': 'turn',
  'cli-turn-read-only': 'turn',
  'local-history-list': 'history',
  'local-history-inspect': 'history',
};

const FIXTURE_ROOT = process.platform === 'win32' ? 'C:\\fixture-root' : '/fixture-root';
const HOST_HOME = join(FIXTURE_ROOT, 'host');
const RUN_HOME = join(FIXTURE_ROOT, 'run');
const SHADOW_HOME = join(RUN_HOME, 'shadow-home');
const PROFILE_HOME = join(FIXTURE_ROOT, 'profile');
const XDG_KEYS = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'];
const HOME_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', ...XDG_KEYS];

function scratchEnv(extra = {}) {
  return {
    ...Object.fromEntries(HOME_KEYS.map((key) => [key, RUN_HOME])),
    TMP: join(RUN_HOME, 'tmp'),
    TEMP: join(RUN_HOME, 'temp'),
    AGENT_ADAPTER_INPUT_FILE: join(RUN_HOME, 'input.json'),
    KEEP_ME: 'operator',
    ...extra,
  };
}

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function activate(t, options = {}) {
  const activation = plugin.create().start();
  t.after(() => activation.stop());
  const harness = await createHarness(t, { helper, plans: PLANS, fixture, ...options });
  return Object.assign(harness, { actions: activation.actions, context: { nativeRuntime: harness.runtime } });
}

const scoped = (h, timeoutMs = 60_000) => ({ ...h.context, signal: AbortSignal.timeout(timeoutMs) });

function inProcessRuntime(frames, code = 0) {
  const child = (rows) => ({
    stdout: Readable.from(rows.map((row) => Buffer.from(JSON.stringify(row) + '\n'))),
    stderr: Readable.from([]),
    exit: (async function* () {
      yield { code: rows === frames ? code : 0, signal: null };
    })(),
    async endInput() {},
    async writeFrozenInput() {},
    async write() {},
    async terminate() {},
  });
  return {
    async prepare() {
      return {};
    },
    async recordPreparedInput() {},
    async openProcess({ planId }) {
      return child(planId === 'cli-open' ? [{ event: 'ready' }] : frames);
    },
  };
}

async function runInProcessTurn(frames, code = 0) {
  const activation = plugin.create().start();
  const context = { nativeRuntime: inProcessRuntime(frames, code), signal: AbortSignal.timeout(5_000) };
  try {
    const opened = await activation.actions['codeagent-cli.openSession'](
      { sessionId: 'inproc', instructions: 'fixture' },
      context,
    );
    assert.equal(opened.ok, true);
    return await Array.fromAsync(
      activation.actions['codeagent-cli.startTurn'](
        { sessionId: 'inproc', invocationId: 'inproc', prompt: 'fixture' },
        context,
      ),
    );
  } finally {
    await activation.stop();
  }
}

const readArgs = async (file) =>
  (await readFile(file, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const MODERN_HELP = [
  'Usage: codeagent [options]',
  '',
  'Options:',
  '  -p, --print                          Print response and exit',
  '  --model <model>                      Model to use',
  '  --effort <level>                     Reasoning effort',
  '  --permission-mode <mode>             Permission mode',
  '  --append-system-prompt-file <file>   Append a system prompt file',
  '  --mcp-config <configs...>            Load MCP servers from JSON files',
  '  --strict-mcp-config                  Only use servers from --mcp-config',
  '  --tools <tools>                      Restrict the available tools',
  '  --session-id <uuid>                  Use a specific session ID',
  '  -r, --resume [sessionId]             Resume a session',
  '  --add-dir <directory>                Additional working directory',
  '  --bare                               Skip hooks, LSP, and plugin sync',
  'Commands:',
  '  auth                                 Show authentication status',
].join('\n');
const BARE_REQUIREMENTS = [
  '--print',
  '--model',
  '--effort',
  '--permission-mode',
  '--append-system-prompt-file',
  '--mcp-config',
  '--strict-mcp-config',
  '--tools',
  '--resume',
  '--add-dir',
];
const DELIVERABLE_LINK_NOTE =
  '当用户明确要求创建可交付的作品（如 HTML 文件），且工具已确认成功写入该文件时，在最终回复中用工作区相对路径给出 Markdown 链接，例如 [demo.html](demo.html)；普通源码修改、只读任务、写入失败、无法确认已落盘或用户明确禁止时，不要给出此类链接，也不要暴露绝对目录。';

test('bare print mode is detected only from an explicit compatible option line', () => {
  assert.equal(helpSupportsBare(MODERN_HELP), true);
  assert.equal(helpSupportsBare(MODERN_HELP, { requiredFlags: BARE_REQUIREMENTS }), true);
  assert.equal(helpSupportsBare(MODERN_HELP, { requiredFlags: [...BARE_REQUIREMENTS, '--session-id'] }), true);
  assert.equal(helpSupportsBare(MODERN_HELP.replace('  --effort <level>                     Reasoning effort\n', '')), true);
  // An incomplete capability list must keep the existing print behavior.
  assert.equal(helpSupportsBare(MODERN_HELP, { requiredFlags: [...BARE_REQUIREMENTS, '--missing'] }), false);

  for (const help of [
    '',
    // Missing bare, prose-only mention, a different option name, or a value option.
    MODERN_HELP.replace('  --bare                               Skip hooks, LSP, and plugin sync\n', ''),
    'Usage: codeagent [options]\nExamples:\n  Use --bare to skip hooks, LSP, and plugin sync',
    MODERN_HELP.replace('--bare  ', '--bare-mode  '),
    'Usage: codeagent [options]\nOptions:\n  --no-plugin-sync                     Skip plugin sync',
    'Usage: codeagent [options]\nOptions:\n  --bare <mode>                        Skip plugin sync',
    'Usage: codeagent [options]\nOptions:\n  --bare is useful because it skips plugin sync',
    // The option line must itself say plugin sync is skipped.
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip hooks and LSP',
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip hooks and LSP\n  --bare-plugin-sync                    Skip plugin sync',
    // Auth/credential or MCP removal declarations keep legacy behavior.
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip plugin sync. OAuth and credentials are not supported.',
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip plugin sync (API key only)',
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip plugin sync; MCP servers are disabled.',
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip plugin sync; no MCP servers.',
    // A bare-mode note outside the option line inherits the same boundary.
    'Usage: codeagent [options]\nOptions:\n  --bare                               Skip hooks, LSP, and plugin sync\nNotes:\n  Bare mode does not support OAuth.',
  ]) {
    assert.equal(helpSupportsBare(help), false, help);
  }
  assert.equal(
    helpSupportsBare(
      'Usage: codeagent [options]\nOptions:\n  --bare\tSkip plugin synchronization\n',
      { requiredFlags: ['--bare'] },
    ),
    true,
  );
  assert.equal(helpSupportsBare('Usage: codeagent [options]\nOptions:\n  --bare Skip plugin sync\n'), true);
  assert.equal(helpSupportsBare('Usage: codeagent [options]\nOptions:\n  --bare   Skip plugin-sync and hooks\n'), true);
});

test('known extension diagnostics are classified without swallowing ordinary output', () => {
  assert.equal(extensionDiagnostic('npm 插件下载中: fixture-package'), 'loading');
  assert.equal(extensionDiagnostic('npm 插件下载失败: Authentication required'), 'failed');
  assert.equal(extensionDiagnostic('npm plugin download failed'), 'failed');
  assert.equal(extensionDiagnostic('npm plugin downloading'), 'loading');
  assert.equal(extensionDiagnostic('npm plugin load failed'), 'failed');
  assert.equal(extensionDiagnostic('npm extension install failed'), 'failed');
  assert.equal(extensionDiagnostic('npm plugin loaded'), '');
  assert.equal(extensionDiagnostic('npm extension installed'), '');
  assert.equal(extensionDiagnostic('npm plugin downloading ...'), 'loading');
  assert.equal(
    extensionDiagnostic('npm error A complete log of this run can be found in: C:\\Users\\fixture\\npm-cache\\_logs'),
    'failed',
  );
  assert.equal(extensionDiagnostic('npm ERR! request to https://registry.npmjs.org/fixture failed'), 'failed');
  assert.equal(extensionDiagnostic('npm ERR! code E401'), 'failed');
  assert.equal(extensionDiagnostic('npm error code E403'), 'failed');
  // A Chinese character inside a machine path or request target is still npm output.
  assert.equal(
    extensionDiagnostic('npm error A complete log of this run can be found in: C:\\用户\\测试\\npm-cache\\_logs'),
    'failed',
  );
  assert.equal(extensionDiagnostic('npm ERR! request to https://fixture.invalid/中文 failed'), 'failed');
  // An English explanation that only quotes the prefix and code stays in the turn.
  assert.equal(extensionDiagnostic('npm error code E401 means authentication failed'), '');
  assert.equal(extensionDiagnostic('Authentication required'), '');
  // An ordinary Chinese answer discussing the phrase is not a machine diagnostic.
  assert.equal(extensionDiagnostic('插件加载失败时，请先检查扩展配置'), '');
  assert.equal(extensionDiagnostic('npm 插件下载失败时，请先检查扩展配置'), '');
  assert.equal(extensionDiagnostic('npm error code E401 表示认证已过期，请重新登录'), '');
  assert.deepEqual(stripExtensionDiagnostics('npm 插件下载失败时，请先检查扩展配置'), {
    failed: false,
    text: 'npm 插件下载失败时，请先检查扩展配置',
  });
  assert.deepEqual(stripExtensionDiagnostics('插件加载失败时，请先检查扩展配置'), {
    failed: false,
    text: '插件加载失败时，请先检查扩展配置',
  });
  assert.deepEqual(
    stripExtensionDiagnostics('npm plugin loaded\nnpm extension installed\nnpm plugin download ... 是普通说明'),
    {
      failed: false,
      text: 'npm plugin loaded\nnpm extension installed\nnpm plugin download ... 是普通说明',
    },
  );
  assert.deepEqual(
    stripExtensionDiagnostics(
      'npm error A complete log of this run can be found in: C:\\Users\\fixture\\npm-cache\\_logs\n' +
        'npm ERR! request to https://registry.npmjs.org/fixture failed\nfixture answer',
    ),
    { failed: true, text: 'fixture answer' },
  );
  assert.deepEqual(
    stripExtensionDiagnostics(
      'npm error A complete log of this run can be found in: C:\\用户\\测试\\npm-cache\\_logs\n' +
        'npm ERR! request to https://fixture.invalid/中文 failed\nfixture answer',
    ),
    { failed: true, text: 'fixture answer' },
  );
  const markdown = '## 总结\n\n- 第一项\n  - 缩进子项\n\n    保留代码缩进\n';
  assert.deepEqual(stripExtensionDiagnostics(markdown), { failed: false, text: markdown });
  assert.deepEqual(
    stripExtensionDiagnostics(
      'npm 插件下载失败: Authentication required\nAuthentication required\nnpm ERR! code E401\n' +
        '    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1\nfixture answer',
    ),
    { failed: true, text: 'fixture answer' },
  );
  assert.deepEqual(
    stripExtensionDiagnostics(
      'npm ERR! code E401\nnpm error code E403\nAuthentication required\n' +
        '    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1',
    ),
    { failed: true, text: '' },
  );
});

test('only the explicit client auth-login diagnostic is treated as a login failure', () => {
  assert.equal(authLoginRequired("Authentication required. Please run 'codeagentcli auth login'"), true);
  assert.equal(authLoginRequired("Authentication required. Please run 'codeagent auth login'"), true);
  assert.equal(authLoginRequired("Your login has expired. Please run 'codeagentcli auth login'."), true);
  assert.equal(authLoginRequired("Login required. Run 'codeagent auth login'."), true);
  assert.equal(authLoginRequired("Token expired. Please run 'codeagentcli auth login'."), true);
  assert.equal(authLoginRequired('Not logged in. Please sign in with `codeagent auth login`.'), true);
  // Authentication wording alone is also emitted by extension/npm failures.
  assert.equal(authLoginRequired('Authentication required'), false);
  assert.equal(authLoginRequired('npm ERR! code E401'), false);
  assert.equal(authLoginRequired('npm 插件下载失败: Authentication required'), false);
  // A command mention without an auth signal or a login instruction is not a login failure.
  assert.equal(authLoginRequired('The codeagent auth login command is unavailable'), false);
  assert.equal(authLoginRequired("Authentication required. Please run 'npm install'"), false);
  // A strict structured logout receipt is explicit login evidence; other forms stay generic.
  assert.equal(authLoginRequired('{"loggedIn":false,"account":"fixture"}'), true);
  assert.equal(authLoginRequired('{"loggedIn":true,"account":"fixture"}'), false);
  assert.equal(authLoginRequired('{"loggedIn":"false"}'), false);
});

test('only the explicit department external-model policy refusal is a policy failure', () => {
  assert.equal(externalModelBlocked('部门已启用外部模型管控，外部模型不可用'), true);
  assert.equal(externalModelBlocked('部门已启用外部模型管控，外部模型不可用。fixture-sensitive-detail'), true);
  assert.equal(externalModelBlocked('部门已启用外部模型管控，请改用内部模型'), false);
  assert.equal(externalModelBlocked('外部模型不可用'), false);
  assert.equal(externalModelBlocked('npm ERR! code E401'), false);
  assert.equal(externalModelBlocked('普通回答：外部模型不可用时会提示'), false);
});

test('a protocol failure carrying the auth-login confirmation stays confidential and typed', async () => {
  const events = await runInProcessTurn([
    { event: 'prepared', declaredServerNames: [] },
    {
      event: 'failure',
      code: 'fixture_protocol_failure',
      message: "Authentication required. Please run 'codeagent auth login'. fixture-sensitive-detail",
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(events),
    /Authentication required|fixture-sensitive-detail|codeagentcli/,
  );
  assert.deepEqual(events, [
    {
      type: 'error',
      code: 'codeagent_not_logged_in',
      message: 'CodeAgent 未登录：请在命令行执行 codeagent auth login 完成登录后重试。',
      disposition: 'terminal',
    },
    { type: 'done', outcome: 'failed', errorCode: 'codeagent_not_logged_in' },
  ]);
});

test('error receipts before init use only confirmed evidence and never echo the raw result', async () => {
  const prepared = { event: 'prepared', declaredServerNames: [] };
  const record = (result, is_error) => ({ event: 'record', value: { type: 'result', subtype: 'success', is_error, result } });
  const text = "Authentication required. Please run 'codeagent auth login'. private-marker";
  const failed = await runInProcessTurn([prepared, record(text, true)], 1);
  assert.equal(failed[0].code, 'codeagent_not_logged_in');
  assert.doesNotMatch(JSON.stringify(failed), /private-marker/);
  const unrelated = await runInProcessTurn([prepared, record(text, false)], 1);
  assert.equal(unrelated[0].code, 'codeagent_cli_exit');
  assert.doesNotMatch(JSON.stringify(unrelated), /private-marker/);
});

test('an explicit unresolved model fails before launching the CLI, while an empty preference is native', async (t) => {
  const h = await activate(t);
  const context = scoped(h, 30_000);
  const sessionId = 'missing-model';
  assert.equal((await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context)).ok, true);
  h.launch.model = ' unknown ';
  const turn = () => Array.fromAsync(h.actions['codeagent-cli.startTurn'](
    { sessionId, invocationId: 'turn-' + h.launch.model, prompt: 'fixture' }, context,
  ));
  const rejected = await turn();
  assert.equal(rejected[0].code, 'codeagent_model_unresolved');
  assert.match(rejected[0].message, /成员设置/);
  assert.equal(h.recorded.length, 0);
  h.launch.model = '';
  assert.equal((await turn()).at(-1).outcome, 'completed');
});

test('a lone authentication wording stays a generic failure without echoing the raw text', async () => {
  const protocol = await runInProcessTurn([
    { event: 'prepared', declaredServerNames: [] },
    { event: 'failure', code: 'fixture_protocol_failure', message: 'Authentication required' },
  ]);
  assert.doesNotMatch(JSON.stringify(protocol), /Authentication required/);
  assert.deepEqual(protocol, [
    {
      type: 'error',
      code: 'fixture_protocol_failure',
      message: 'CodeAgent 返回了认证相关错误，但未确认客户端登录状态。请检查客户端状态后重试。',
      disposition: 'terminal',
    },
    { type: 'done', outcome: 'failed', errorCode: 'fixture_protocol_failure' },
  ]);

  const receipt = await runInProcessTurn([
    { event: 'prepared', declaredServerNames: [] },
    { event: 'record', value: { type: 'system', subtype: 'init', session_id: 'inproc-session' } },
    {
      event: 'record',
      value: {
        type: 'result',
        session_id: 'inproc-session',
        num_turns: 1,
        subtype: 'error_during_execution',
        is_error: true,
        result: 'Authentication required',
      },
    },
  ]);
  assert.doesNotMatch(JSON.stringify(receipt), /Authentication required/);
  assert.deepEqual(
    receipt.filter((event) => event.type === 'error').map((event) => event.code),
    ['error_during_execution'],
  );
  assert.match(receipt.find((event) => event.type === 'error').message, /未确认客户端登录状态/);
  assert.deepEqual(receipt.at(-1), {
    type: 'done',
    outcome: 'failed',
    errorCode: 'error_during_execution',
  });
});

test('CLI routes standalone npm diagnostics and result-only answers through the same receipt decision', async () => {
  const prepared = { event: 'prepared', declaredServerNames: [] };
  const record = (value) => ({ event: 'record', value });
  const init = record({ type: 'system', subtype: 'init', session_id: 'inproc-session', model: 'fixture-model' });
  const rawNpm =
    'npm error A complete log of this run can be found in: C:\\Users\\fixture\\npm-cache\\_logs\n' +
    'npm ERR! request to https://registry.npmjs.org/fixture failed\n' +
    'npm ERR! code E401\nnpm error code E403\nAuthentication required\n' +
    '    at C:\\Users\\fixture\\node_modules\\fixture\\index.js:1:1';
  const npmNoise = /Authentication required|node_modules|npm (?:ERR!|error)|A complete log|registry\.npmjs/;

  const legacy = await runInProcessTurn([
    prepared,
    ...rawNpm.split('\n').map((text) => ({ event: 'plain_text', text })),
  ]);
  assert.doesNotMatch(JSON.stringify(legacy), npmNoise);
  assert.deepEqual(legacy.filter((event) => event.type === 'output'), []);
  assert.deepEqual(
    legacy.filter((event) => event.type === 'error').map((event) => event.code),
    ['codeagent_extension_unavailable'],
  );
  assert.deepEqual(legacy.at(-1), {
    type: 'done',
    outcome: 'failed',
    errorCode: 'codeagent_extension_unavailable',
  });

  const failureFrame = await runInProcessTurn([
    prepared,
    { event: 'failure', code: 'fixture_npm_failure', message: rawNpm },
  ]);
  assert.doesNotMatch(JSON.stringify(failureFrame), npmNoise);
  assert.deepEqual(failureFrame, [
    {
      type: 'error',
      code: 'codeagent_extension_unavailable',
      message: 'CodeAgent 启动时未能加载本地扩展，尚未收到模型回复。请确认客户端扩展可用后重试。',
      disposition: 'terminal',
    },
    { type: 'done', outcome: 'failed', errorCode: 'codeagent_extension_unavailable' },
  ]);

  const receipt = await runInProcessTurn([
    prepared,
    init,
    record({
      type: 'assistant',
      session_id: 'inproc-session',
      message: { id: 'kept', content: [{ type: 'text', text: 'kept answer' }] },
    }),
    record({
      type: 'result',
      session_id: 'inproc-session',
      num_turns: 1,
      subtype: 'error_during_execution',
      is_error: true,
      result: rawNpm,
    }),
  ]);
  assert.doesNotMatch(JSON.stringify(receipt), npmNoise);
  assert.deepEqual(receipt.filter((event) => event.type === 'output'), [
    { type: 'output', text: 'kept answer' },
  ]);
  assert.deepEqual(
    receipt.filter((event) => event.type === 'error').map((event) => event.code),
    ['codeagent_extension_unavailable'],
  );
  assert.deepEqual(receipt.at(-1), {
    type: 'done',
    outcome: 'failed',
    errorCode: 'codeagent_extension_unavailable',
  });

  const answer = '## 总结\n\n- 第一项\n  - 缩进子项\n\n    保留代码缩进\n';
  const resultOnly = await runInProcessTurn([
    prepared,
    init,
    record({ type: 'result', session_id: 'inproc-session', num_turns: 1, subtype: 'success', is_error: false, result: answer }),
  ]);
  assert.deepEqual(resultOnly.slice(1), [
    { type: 'output', text: answer },
    { type: 'done', outcome: 'completed' },
  ]);

  const streamed = await runInProcessTurn([
    prepared,
    init,
    record({
      type: 'stream_event',
      session_id: 'inproc-session',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'same answer' } },
    }),
    record({
      type: 'result',
      session_id: 'inproc-session',
      num_turns: 1,
      subtype: 'success',
      is_error: false,
      result: 'same answer',
    }),
  ]);
  assert.deepEqual(streamed.filter((event) => event.type === 'output'), [
    { type: 'output', text: 'same answer' },
  ]);
});

test('the CLI child keeps the operator environment and withholds helper plumbing', () => {
  const hostHome = join(process.cwd(), 'fixture-home');
  const env = buildCliChildEnv(
    { hostHome, nativeEnvironment: { CODEAGENT3_CONFIG_DIR: join(hostHome, '.cac') } },
    {
      baseEnv: {
        NODE_OPTIONS: '--permission --allow-fs-read=* --trace-warnings',
        HOME: 'scratch-home',
        USERPROFILE: 'scratch-home',
        AGENT_ADAPTER_INPUT_FILE: join(hostHome, 'input.json'),
        KEEP_ME: 'operator',
      },
    },
  );
  // Host/operator options belong to the operator; this adapter must not rewrite them.
  assert.equal(env.NODE_OPTIONS, '--permission --allow-fs-read=* --trace-warnings');
  assert.equal(env.HOME, hostHome);
  assert.equal(env.USERPROFILE, hostHome);
  assert.equal(env.CODEAGENT3_CONFIG_DIR, join(hostHome, '.cac'));
  assert.equal('AGENT_ADAPTER_INPUT_FILE' in env, false);
  assert.equal(env.KEEP_ME, 'operator');
});

test('without input.profileHome a real turn still returns run-home caches to the host profile', () => {
  const baseEnv = scratchEnv();
  const original = structuredClone(baseEnv);
  const env = buildCliChildEnv(
    { hostHome: HOST_HOME, runHome: RUN_HOME, nativeEnvironment: { CODEAGENT3_CONFIG_DIR: join(HOST_HOME, '.cac') } },
    { baseEnv },
  );

  assert.equal(env.HOME, HOST_HOME);
  assert.equal(env.USERPROFILE, HOST_HOME);
  assert.equal(env.CODEAGENT3_CONFIG_DIR, join(HOST_HOME, '.cac'));
  assert.equal(env.TMP, baseEnv.TMP);
  assert.equal(env.TEMP, baseEnv.TEMP);
  assert.equal(env.KEEP_ME, 'operator');
  assert.equal('AGENT_ADAPTER_INPUT_FILE' in env, false);

  if (process.platform === 'win32') {
    assert.equal(env.APPDATA, join(HOST_HOME, 'AppData', 'Roaming'));
    assert.equal(env.LOCALAPPDATA, join(HOST_HOME, 'AppData', 'Local'));
  }
  // XDG may be removed or restored to real directories, but never back to the scratch home.
  for (const key of XDG_KEYS) {
    if (env[key]) assert.equal(isInside(RUN_HOME, env[key]), false, `${key} still points into the run home`);
  }
  assert.deepEqual(baseEnv, original);
});

test('the real Host shape restores caches that all start at input.profileHome', () => {
  const baseEnv = {
    ...Object.fromEntries(HOME_KEYS.map((key) => [key, PROFILE_HOME])),
    TMP: join(PROFILE_HOME, 'tmp'),
    TEMP: join(PROFILE_HOME, 'temp'),
    AGENT_ADAPTER_INPUT_FILE: join(PROFILE_HOME, 'input.json'),
    KEEP_ME: 'operator',
  };
  const original = structuredClone(baseEnv);
  const env = buildCliChildEnv(
    {
      hostHome: HOST_HOME,
      profileHome: PROFILE_HOME,
      runHome: RUN_HOME,
      nativeEnvironment: { CODEAGENT3_CONFIG_DIR: join(HOST_HOME, '.cac') },
    },
    { baseEnv },
  );

  assert.equal(env.HOME, HOST_HOME);
  assert.equal(env.USERPROFILE, HOST_HOME);
  assert.equal(env.CODEAGENT3_CONFIG_DIR, join(HOST_HOME, '.cac'));
  assert.equal(env.XDG_CONFIG_HOME, join(HOST_HOME, '.config'));
  assert.equal(env.XDG_DATA_HOME, join(HOST_HOME, '.local', 'share'));
  assert.equal(env.XDG_CACHE_HOME, join(HOST_HOME, '.cache'));
  if (process.platform === 'win32') {
    assert.equal(env.APPDATA, join(HOST_HOME, 'AppData', 'Roaming'));
    assert.equal(env.LOCALAPPDATA, join(HOST_HOME, 'AppData', 'Local'));
  } else {
    assert.equal(env.APPDATA, baseEnv.APPDATA);
    assert.equal(env.LOCALAPPDATA, baseEnv.LOCALAPPDATA);
  }
  assert.equal(env.TMP, baseEnv.TMP);
  assert.equal(env.TEMP, baseEnv.TEMP);
  assert.equal(env.KEEP_ME, 'operator');
  assert.equal('AGENT_ADAPTER_INPUT_FILE' in env, false);
  for (const key of XDG_KEYS) {
    assert.equal(isInside(PROFILE_HOME, env[key]), false, `${key} still points into the helper profile`);
  }
  assert.deepEqual(baseEnv, original);
});

test('a real Host shadow probe pins every cache to the shadow home', () => {
  const baseEnv = {
    ...Object.fromEntries(HOME_KEYS.map((key) => [key, PROFILE_HOME])),
  };
  const original = structuredClone(baseEnv);
  const env = buildCliChildEnv(
    { hostHome: HOST_HOME, profileHome: PROFILE_HOME, runHome: RUN_HOME },
    { baseEnv, home: SHADOW_HOME },
  );

  assert.equal(env.HOME, SHADOW_HOME);
  assert.equal(env.USERPROFILE, SHADOW_HOME);
  for (const key of process.platform === 'win32' ? ['APPDATA', 'LOCALAPPDATA', ...XDG_KEYS] : XDG_KEYS) {
    assert.equal(env[key], SHADOW_HOME, `${key} left the shadow home`);
  }
  for (const key of ['APPDATA', 'LOCALAPPDATA', ...XDG_KEYS]) {
    if (env[key]) assert.equal(isInside(HOST_HOME, env[key]), false, `${key} opened the durable profile`);
  }
  assert.deepEqual(baseEnv, original);
});

test('operator cache locations outside the helper roots are preserved verbatim', () => {
  const custom = Object.fromEntries(
    ['APPDATA', 'LOCALAPPDATA', ...XDG_KEYS].map((key) => [key, join(FIXTURE_ROOT, 'custom', key)]),
  );
  const baseEnv = {
    ...scratchEnv(custom),
    HOME: PROFILE_HOME,
    USERPROFILE: PROFILE_HOME,
  };
  const env = buildCliChildEnv(
    { hostHome: HOST_HOME, profileHome: PROFILE_HOME, runHome: RUN_HOME },
    { baseEnv },
  );

  for (const [key, value] of Object.entries(custom)) assert.equal(env[key], value);
  assert.equal(env.HOME, HOST_HOME);
  assert.equal(env.USERPROFILE, HOST_HOME);
});

test('an explicit shadow catalog home stays isolated from the real user profile', () => {
  const baseEnv = scratchEnv();
  const original = structuredClone(baseEnv);
  const env = buildCliChildEnv(
    { hostHome: HOST_HOME, runHome: RUN_HOME, nativeEnvironment: { CODEAGENT3_CONFIG_DIR: join(HOST_HOME, '.cac') } },
    { baseEnv, home: SHADOW_HOME },
  );

  assert.equal(env.HOME, SHADOW_HOME);
  assert.equal(env.USERPROFILE, SHADOW_HOME);
  assert.equal(env.TMP, baseEnv.TMP);
  assert.equal(env.TEMP, baseEnv.TEMP);
  for (const key of ['APPDATA', 'LOCALAPPDATA', ...XDG_KEYS]) {
    if (env[key]) assert.equal(isInside(HOST_HOME, env[key]), false, `${key} was restored to the real profile`);
  }
  assert.deepEqual(baseEnv, original);
});

test('a helper startup failure settles as a typed failed turn, not a raw exception', async () => {
  const actions = plugin.create().start().actions;
  const runtime = {
    async prepare() {
      return {};
    },
    async recordPreparedInput() {},
    async openProcess({ planId }) {
      if (planId === 'cli-open') {
        return {
          stdout: Readable.from([Buffer.from(JSON.stringify({ event: 'ready' }) + '\n')]),
          stderr: Readable.from([]),
          exit: (async function* () {
            yield { code: 0, signal: null };
          })(),
          async endInput() {},
          async terminate() {},
        };
      }
      throw new Error('C:\\Users\\private\\codeagent-helper.mjs crashed');
    },
  };
  const context = { nativeRuntime: runtime, signal: AbortSignal.timeout(5_000) };
  assert.equal(
    (await actions['codeagent-cli.openSession']({ sessionId: 'startup', instructions: 'fixture' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    actions['codeagent-cli.startTurn']({ sessionId: 'startup', invocationId: 'turn', prompt: 'fixture' }, context),
  );
  assert.doesNotMatch(JSON.stringify(events), /private|codeagent-helper|crashed/);
  assert.deepEqual(
    events.filter((event) => event.type === 'error').map((event) => event.code),
    ['codeagent_cli_failed'],
  );
  assert.deepEqual(events.at(-1), { type: 'done', outcome: 'failed', errorCode: 'codeagent_cli_failed' });
});

test('a present CLI is reported from files alone and never executed by detection', async (t) => {
  const h = await activate(t);
  const failed = join(h.root, 'broken-probe.mjs');
  const marker = join(h.root, 'probe-marker.txt');
  await writeFile(
    failed,
    "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.PROBE_MARKER, 'ran'); process.exitCode = 1;",
  );
  h.launch.args = [failed];
  h.env.PROBE_MARKER = marker;
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h)), {
    status: 'login-required',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  // File-only detection is the reason a slow enterprise machine can never be
  // judged unavailable: the client must not have been started at all.
  await assert.rejects(readFile(marker, 'utf8'));
});

test('a Node launcher without the client script is unavailable before it can consume conversation input', async (t) => {
  const h = await activate(t);
  for (const args of [[], ['-']]) {
    h.launch.args = args;
    const result = await h.actions['codeagent-cli.detect']({}, scoped(h));
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, 'codeagent_cli_entry_missing');
  }
});

test('codeagent-cli detect reports install and login state', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  h.env.FAKE_CODEAGENT_CLI_AUTH = 'logged-out';
  h.env.FAKE_CODEAGENT_CLI_AUTH_LOG = join(h.root, 'auth-status.log');
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'login-required',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  // Detection reads files only: no `auth status` (or any other) probe runs.
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));

  await writeFile(
    join(h.hostHome, '.cac', '.credentials.json'),
    JSON.stringify({ oauthAccount: { email: 'fixture@example.invalid' } }),
  );
  h.env.FAKE_CODEAGENT_CLI_AUTH = 'logged-in';
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'ready',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));
});

test('CLI detect never probes auth status and never echoes credential material', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  h.env.FAKE_CODEAGENT_CLI_AUTH = 'logged-out-exit1';
  h.env.FAKE_CODEAGENT_CLI_AUTH_LOG = join(h.root, 'auth-status.log');
  await writeFile(join(h.hostHome, '.cac.json'), JSON.stringify({ userID: 'fixture-user', oauthAccount: { email: 'fixture@example.invalid' } }));
  await writeFile(join(h.hostHome, '.cac', 'settings.json'), JSON.stringify({ model: 'fixture-model' }));
  await writeFile(
    join(h.hostHome, '.cac', '.credentials.json'),
    JSON.stringify({ oauthAccount: { email: 'fixture@example.invalid' } }),
  );

  const result = await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000));
  assert.deepEqual(result, {
    // Local login material decides readiness; a real expiry is graded by the
    // turn's own CLI output (codeagent_not_logged_in), never by a preflight.
    status: 'ready',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
    configuredModel: 'fixture-model',
  });
  assert.doesNotMatch(
    JSON.stringify(result),
    /fixture-auth-sensitive|loggedIn|stderr|fixture-user|fixture@example\.invalid/,
  );
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));
});

test('CLI detect keeps an explicit API-key gateway usable when interactive auth is logged out', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  h.env.FAKE_CODEAGENT_CLI_AUTH = 'logged-out';
  await writeFile(
    join(h.hostHome, '.cac', 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'https://fixture.invalid',
        ANTHROPIC_AUTH_TOKEN: 'fixture-secret-token',
      },
    }),
  );

  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'ready',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
    configurationMode: 'custom',
  });
});

test('CLI detect treats non-boolean, malformed, failed and incompatible auth receipts as unknown', { timeout: 90_000 }, async (t) => {
  const h = await activate(t);
  for (const mode of ['invalid', 'malformed', 'error', 'true-exit1', 'false-exit2']) {
    h.env.FAKE_CODEAGENT_CLI_AUTH = mode;
    const result = await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000));
    assert.deepEqual(result, {
      status: 'login-required',
      version: '1.2616.0',
      supportsNativeTool: true,
      capabilities: { carriers: ['cli'] },
    });
    assert.doesNotMatch(JSON.stringify(result), /fixture-auth-sensitive|loggedIn|stderr/);
  }
});

test('CLI detect falls back to local compatibility when the client declares no auth command', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  h.env.FAKE_CODEAGENT_CLI_NO_AUTH = '1';
  h.env.FAKE_CODEAGENT_CLI_AUTH = 'logged-out';
  h.env.FAKE_CODEAGENT_CLI_AUTH_LOG = join(h.root, 'auth-status.log');

  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'login-required',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));

  await writeFile(
    join(h.hostHome, '.cac', '.credentials.json'),
    JSON.stringify({ oauthAccount: { email: 'fixture@example.invalid' } }),
  );
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'ready',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));
});

test('CLI grades an unauthenticated turn from the real CLI, then retries in the same session after login', { timeout: 90_000 }, async (t) => {
  const h = await activate(t);
  // A stale logged-out status receipt must not gate the turn: only the real CLI output decides.
  h.env.FAKE_CODEAGENT_CLI_AUTH = 'logged-out-exit1';
  h.env.FAKE_CODEAGENT_CLI_AUTH_LOG = join(h.root, 'auth-status.log');
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'turn-args.log');
  h.env.FAKE_CODEAGENT_CLI_FAILURE = 'auth-stderr-chunked';
  const context = scoped(h, 60_000);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'auth-gate', instructions: 'fixture identity' }, context)).ok,
    true,
  );

  const blocked = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'auth-gate', invocationId: 'turn-blocked', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.deepEqual(blocked, [
    {
      type: 'error',
      code: 'codeagent_not_logged_in',
      message: 'CodeAgent 未登录：请在命令行执行 codeagent auth login 完成登录后重试。',
      disposition: 'terminal',
    },
    { type: 'done', outcome: 'failed', errorCode: 'codeagent_not_logged_in' },
  ]);
  assert.doesNotMatch(
    JSON.stringify(blocked),
    /fixture-auth-sensitive|loggedIn|stderr|退出码|Authentication required|exit code/i,
  );
  // The real print-mode turn ran; the login verdict came from its stderr, not a preflight probe.
  assert.equal((await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG)).length, 1);
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));

  delete h.env.FAKE_CODEAGENT_CLI_FAILURE;
  const retried = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'auth-gate', invocationId: 'turn-after-login', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(retried[0].type, 'native_bound');
  assert.equal(retried.at(-1).outcome, 'completed');
  assert.equal(
    retried.filter((event) => event.type === 'output').map((event) => event.text).join(''),
    'fixture answer',
  );
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));
});

test('CLI runs consecutive and resumed turns without any auth status probe', { timeout: 120_000 }, async (t) => {
  // A stale logged-out receipt must not pre-reject a turn whose real CLI conversation succeeds.
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_AUTH: 'logged-out-exit1' } });
  h.env.FAKE_CODEAGENT_CLI_AUTH_LOG = join(h.root, 'auth-status.log');
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'turn-args.log');
  const context = scoped(h, 90_000);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'multi', instructions: 'fixture identity' }, context)).ok,
    true,
  );

  const first = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'multi', invocationId: 'turn-1', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(first[0].type, 'native_bound');
  assert.equal(first.at(-1).outcome, 'completed');
  const nativeSessionId = first[0].nativeSessionId;

  // Resume the bound native session in a second real conversation.
  await mkdir(join(h.hostHome, '.cac', 'projects', 'fixture-project'), { recursive: true });
  await writeFile(join(h.hostHome, '.cac', 'projects', 'fixture-project', `${nativeSessionId}.jsonl`), '');
  assert.deepEqual(
    await h.actions['codeagent-cli.openSession'](
      { sessionId: 'multi-resume', instructions: 'fixture identity', resume: { nativeSessionId } },
      context,
    ),
    { ok: true, binding: { state: 'bound', nativeSessionId } },
  );

  const second = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'multi-resume', invocationId: 'turn-2', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(second.at(-1).outcome, 'completed');
  assert.equal(
    second.filter((event) => event.type === 'output').map((event) => event.text).join(''),
    'fixture answer',
  );

  const [firstArgs, resumedArgs] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  assert.ok(firstArgs.includes('--bare'));
  assert.ok(resumedArgs.includes('--bare'));
  assert.equal(firstArgs.includes('--resume'), false);
  const resumeIndex = resumedArgs.indexOf('--resume');
  assert.deepEqual(resumedArgs.slice(resumeIndex, resumeIndex + 2), ['--resume', nativeSessionId]);
  // detect/activation may read auth status; real turns, including the resumed one, must not.
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));
});

test('codeagent-cli starts the helper at input.profileHome and restores caches to the real Host home', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: {
      FAKE_CODEAGENT_CLI_EXPECT_CHILD_ENV: '1',
      FAKE_CODEAGENT_CLI_EXPECT_PROFILE_CACHES: '1',
      NODE_OPTIONS: '--no-warnings',
    },
  });
  h.env.FAKE_CODEAGENT_CLI_EXPECT_HOME = h.hostHome;
  h.env.FAKE_CODEAGENT_CLI_EXPECT_CONFIG_DIR = join(h.hostHome, '.cac');
  assert.notEqual(h.hostHome, h.privateProfileHome);
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'env', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn']({ sessionId: 'env', invocationId: 'inv-env', prompt: 'fixture prompt' }, context),
  );
  assert.equal(events.at(-1).outcome, 'completed');
  const run = h.runs.at(-1);
  const descriptor = run.descriptor;
  assert.equal(descriptor.hostHome, h.hostHome);
  assert.equal(descriptor.profileHome, h.privateProfileHome);
  assert.notEqual(descriptor.profileHome, descriptor.hostHome);
  assert.notEqual(descriptor.runHome, descriptor.profileHome);
  // The real helper child starts with HOME, USERPROFILE and all five profile cache variables
  // exactly at input.profileHome; only the fake CLI child sees the restored durable paths.
  for (const key of HOME_KEYS) {
    assert.equal(run.profileEnv[key], descriptor.profileHome, `${key} did not start at input.profileHome`);
  }
});

test('a valid models -v response confirms CLI when a launcher rejects both metadata flags', async (t) => {
  const h = await activate(t);
  const client = join(h.root, 'catalog-only.mjs');
  await writeFile(client, "if (process.argv.slice(2).join(' ') === 'models -v') console.log(JSON.stringify([{id:'available'}])); else process.exitCode = 2;");
  h.launch.args = [client];
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h)), {
    status: 'login-required',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
  const catalog = await h.actions['codeagent-cli.catalog']({}, scoped(h));
  assert.equal(catalog.status, 'live');
  assert.deepEqual(catalog.models, [{ value: 'available', label: 'available' }]);
});

test('CLI catalog lists live models even when help omits models and the cache only knows the default', async (t) => {
  const models = Array.from({ length: 17 }, (_, i) => ({ value: 'model-' + i, label: 'Model ' + i }));
  const rows = [...models, { id: 'model-1' }, null, 'default', { value: '' }];
  const h = await activate(t, { env: { FAKE_CODEAGENT_MODELS: JSON.stringify(rows) } });
  await writeFile(join(h.hostHome, '.cac', 'settings.json'), JSON.stringify({ model: 'model-0' }));
  const result = await h.actions['codeagent-cli.catalog']({}, scoped(h));
  assert.equal(result.status, 'live');
  assert.deepEqual(result.models, models);
  assert.equal(result.defaultModel, 'model-0');
});

test('CLI catalog keeps the configured model when the client prints non-JSON output', async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_MODELS: 'unknown command' } });
  await writeFile(join(h.hostHome, '.cac', 'settings.json'), JSON.stringify({ model: 'cached' }));
  const result = await h.actions['codeagent-cli.catalog']({}, scoped(h));
  assert.equal(result.status, 'configured');
  assert.deepEqual(result.models, [{ value: 'cached', label: 'cached' }]);
});

test('codeagent-cli catalog falls back to the local model cache', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  await writeFile(
    join(h.hostHome, '.cac', 'settings.json'),
    JSON.stringify({ model: 'fixture-model' }),
  );
  assert.deepEqual(await h.actions['codeagent-cli.catalog']({}, scoped(h)), {
    status: 'configured',
    models: [{ value: 'fixture-model', label: 'fixture-model' }],
    defaultModel: 'fixture-model',
    defaultModelLabel: 'fixture-model',
    defaultModelSource: 'tool_config',
  });
});

test('codeagent-cli openSession binds, resumes and rejects unavailable transcripts', { timeout: 60_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h);
  assert.deepEqual(
    await h.actions['codeagent-cli.openSession']({ sessionId: 'fresh', instructions: 'fixture identity' }, context),
    { ok: true, binding: { state: 'pending_first_input' } },
  );

  const nativeId = 'fixture-cli-resume-1';
  await mkdir(join(h.hostHome, '.cac', 'projects', 'fixture-project'), { recursive: true });
  await writeFile(join(h.hostHome, '.cac', 'projects', 'fixture-project', `${nativeId}.jsonl`), '');
  assert.deepEqual(
    await h.actions['codeagent-cli.openSession'](
      { sessionId: 'resume', instructions: 'fixture identity', resume: { nativeSessionId: nativeId } },
      context,
    ),
    { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } },
  );

  const missing = await h.actions['codeagent-cli.openSession'](
    { sessionId: 'missing', instructions: 'fixture identity', resume: { nativeSessionId: 'fixture-cli-missing' } },
    context,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'resume_unavailable');
});

test('codeagent-cli startTurn builds print mode flags and streams records', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: {
      FAKE_CODEAGENT_CLI_EXPECT_MCP: '["fixture-mcp"]',
      FAKE_CODEAGENT_CLI_EXPECT_APPEND: `fixture identity\n\nfixture system\n\n${DELIVERABLE_LINK_NOTE}`,
      FAKE_CODEAGENT_CLI_EXPECT_ADD_DIR: '1',
    },
    launch: {
      systemPrompt: 'fixture system',
      mcpConfiguration: { mcpServers: { 'fixture-mcp': { command: 'fixture-command' } } },
    },
  });
  const imagePath = join(h.root, 'fixture.png');
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  h.launch.messageImagePaths = [imagePath];
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');

  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'turn', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'turn', invocationId: 'inv-1', prompt: 'Identity: fixture\nfixture prompt' },
      context,
    ),
  );
  assert.equal(events[0].type, 'native_bound');
  assert.deepEqual(events.slice(1), [
    { type: 'thinking', text: 'considering' },
    { type: 'output', text: 'fixture ' },
    { type: 'output', text: 'answer' },
    { type: 'tool_call', callId: 'call-1', name: 'Read', input: { file_path: 'fixture.txt' } },
    { type: 'tool_result', callId: 'call-1', status: 'ok', output: 'tool output' },
    {
      type: 'done',
      outcome: 'completed',
      messageUsage: {
        inputTokens: 10,
        lastTurnInputTokens: 10,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
        numTurns: 1,
      },
    },
  ]);
  assert.deepEqual(h.recorded[0], {
    nativeInstructions: 'fixture identity',
    appendInstructions: 'fixture system',
    promptSuffix: `\n\n[Local image path: ${imagePath}]`,
    declaredServerNames: ['fixture-mcp'],
  });

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--include-partial-messages'));
  assert.ok(args.includes('--disable-update'));
  assert.ok(args.includes('--skip-safe-check'));
  assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), [
    '--permission-mode',
    'bypassPermissions',
  ]);
  assert.ok(args.includes('--mcp-config'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--bare'));
  assert.ok(args.includes('--append-system-prompt-file'));
  assert.deepEqual(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 2), [
    '--add-dir',
    h.root,
  ]);
});

test('codeagent-cli adds --bare to a modern print turn and keeps login, model, MCP and append flags', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: {
      FAKE_CODEAGENT_CLI_AUTH: 'logged-out-exit1',
      FAKE_CODEAGENT_CLI_EXPECT_BARE: '1',
      FAKE_CODEAGENT_CLI_EXPECT_MCP: '["fixture-mcp"]',
      FAKE_CODEAGENT_CLI_EXPECT_APPEND: `fixture identity\n\nfixture system\n\n${DELIVERABLE_LINK_NOTE}`,
    },
    launch: {
      model: 'fixture-model',
      systemPrompt: 'fixture system',
      mcpConfiguration: { mcpServers: { 'fixture-mcp': { command: 'fixture-command' } } },
    },
  });
  await writeFile(
    join(h.hostHome, '.cac', '.credentials.json'),
    JSON.stringify({ oauthAccount: { email: 'fixture@example.invalid' } }),
  );
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');
  h.env.FAKE_CODEAGENT_CLI_AUTH_LOG = join(h.root, 'auth-status.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'bare', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'bare', invocationId: 'turn-bare', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(events.at(-1).outcome, 'completed');

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--bare'));
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'fixture-model']);
  assert.ok(args.includes('--mcp-config'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--append-system-prompt-file'));
  // A real print turn never runs an auth-status probe, even with cached login configuration.
  await assert.rejects(readFile(h.env.FAKE_CODEAGENT_CLI_AUTH_LOG, 'utf8'));
});

test('codeagent-cli withholds --bare for missing, legacy, prose-only, incomplete or incompatible help', { timeout: 180_000 }, async (t) => {
  const scenarios = [
    ['legacy', { env: { FAKE_CODEAGENT_CLI_LEGACY: '1', FAKE_CODEAGENT_CLI_VERSION: '1.2605.0' } }],
    ['missing-help', { env: { FAKE_CODEAGENT_CLI_HELP_FAIL: '1' } }],
    ['prose', { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'prose' } }],
    ['other-option', { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'other' } }],
    ['no-plugin-sync', { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'no-sync' } }],
    ['auth-unsupported', { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'auth' } }],
    ['api-key-only', { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'api-key' } }],
    ['mcp-disabled', { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'mcp' } }],
    [
      'incomplete-capabilities',
      { env: { FAKE_CODEAGENT_CLI_BARE_MODE: 'incomplete' }, launch: { model: 'fixture-model' } },
    ],
  ];
  for (const [name, options] of scenarios) {
    const h = await activate(t, {
      ...options,
      env: { ...options.env, FAKE_CODEAGENT_CLI_EXPECT_NO_BARE: '1' },
    });
    h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, `args-${name}.log`);
    const context = scoped(h);
    assert.equal(
      (await h.actions['codeagent-cli.openSession']({ sessionId: name, instructions: 'fixture identity' }, context)).ok,
      true,
      name,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn'](
        { sessionId: name, invocationId: `turn-${name}`, prompt: 'fixture prompt' },
        context,
      ),
    );
    assert.equal(events.at(-1).outcome, 'completed', name);
    const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
    assert.equal(args.includes('--bare'), false, `${name} must keep the legacy print args`);
  }
});

test('codeagent-cli read-only turns restrict tools and skip MCP', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    readOnly: true,
    env: {
      FAKE_CODEAGENT_CLI_EXPECT_READONLY: '1',
      FAKE_CODEAGENT_CLI_EXPECT_APPEND: 'fixture identity',
    },
  });
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'ro', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'ro', invocationId: 'inv-ro', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(h.recorded[0], {
    nativeInstructions: 'fixture identity',
    declaredServerNames: [],
  });

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  const modeAt = args.indexOf('--permission-mode');
  assert.deepEqual(args.slice(modeAt, modeAt + 2), ['--permission-mode', 'plan']);
  const toolsAt = args.indexOf('--tools');
  assert.deepEqual(args.slice(toolsAt, toolsAt + 2), ['--tools', '']);
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args.includes('--mcp-config'), false);
  assert.ok(args.includes('--bare'));
});

test('codeagent-cli trims flags missing from the 1.2605 help output', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: { FAKE_CODEAGENT_CLI_LEGACY: '1' },
    launch: { systemPrompt: 'fixture system' },
  });
  h.env.FAKE_CODEAGENT_CLI_VERSION = '1.2605.0';
  h.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(h.root, 'args.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'legacy', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'legacy', invocationId: 'inv-legacy', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.equal(events[0].type, 'native_bound');
  assert.deepEqual(events.slice(1, 5), [
    { type: 'output', text: 'fixture answer' },
    { type: 'tool_call', callId: 'call-1', name: 'Read', input: { file_path: 'fixture.txt' } },
    { type: 'tool_result', callId: 'call-1', status: 'ok', output: 'tool output' },
    {
      type: 'done',
      outcome: 'completed',
      messageUsage: {
        inputTokens: 10,
        lastTurnInputTokens: 10,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
        numTurns: 1,
      },
    },
  ]);

  const [args] = await readArgs(h.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  for (const dropped of ['--include-partial-messages', '--disable-update', '--skip-safe-check']) {
    assert.equal(args.includes(dropped), false, `${dropped} should be filtered out`);
  }
  assert.equal(args.includes('--bare'), false);
  assert.ok(args.includes('--append-system-prompt-file'));
});

test('codeagent-cli appends the conditional deliverable note only to writable turns with append instructions', { timeout: 180_000 }, async (t) => {
  const appendBody = async (h) => readFile(join(h.runs.at(-1).descriptor.runHome, 'append.txt'), 'utf8');
  const runTurn = async (h, sessionId) => {
    const context = scoped(h);
    assert.equal(
      (await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture identity' }, context)).ok,
      true,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn'](
        { sessionId, invocationId: `turn-${sessionId}`, prompt: 'fixture prompt' },
        context,
      ),
    );
    assert.equal(events.at(-1).outcome, 'completed');
  };

  // A writable turn that already appends instructions carries the exact convention in its body.
  const writable = await activate(t, { launch: { systemPrompt: 'fixture system' } });
  await runTurn(writable, 'delivery');
  assert.equal(await appendBody(writable), `fixture identity\n\nfixture system\n\n${DELIVERABLE_LINK_NOTE}`);
  assert.deepEqual(writable.recorded[0], {
    nativeInstructions: 'fixture identity',
    appendInstructions: 'fixture system',
    declaredServerNames: [],
  });

  // Read-only turns keep the caller's append body unchanged.
  const readOnly = await activate(t, { readOnly: true, launch: { systemPrompt: 'fixture system' } });
  await runTurn(readOnly, 'delivery-read-only');
  assert.equal(await appendBody(readOnly), 'fixture identity\n\nfixture system');

  // A turn without any appended instructions neither writes a file nor passes the flag.
  const plain = await activate(t, { launch: { instructions: '', systemPrompt: '' } });
  plain.env.FAKE_CODEAGENT_CLI_ARGS_LOG = join(plain.root, 'args-plain.log');
  await runTurn(plain, 'delivery-plain');
  const [plainArgs] = await readArgs(plain.env.FAKE_CODEAGENT_CLI_ARGS_LOG);
  assert.equal(plainArgs.includes('--append-system-prompt-file'), false);
  await assert.rejects(readFile(join(plain.runs.at(-1).descriptor.runHome, 'append.txt'), 'utf8'));
});

test('codeagent-cli degrades to plain text when the build ignores stream-json', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_PLAIN: '1', FAKE_CODEAGENT_CLI_LEGACY: '1' } });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'plain', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'plain', invocationId: 'inv-plain', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.deepEqual(events, [
    { type: 'output', text: 'legacy plain answer\n' },
    { type: 'output', text: 'second line\n' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('CLI keeps a legacy plain answer after an extension warning', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_PLAIN: '1' } });
  h.env.FAKE_CODEAGENT_CLI_FAILURE = 'plain-warning';
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'plain-warning', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'plain-warning', invocationId: 'inv-plain-warning', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-detail|npm 插件/);
  assert.deepEqual(events, [
    { type: 'output', text: 'legacy answer after warning\n' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('CLI rejects a plain-text diagnostic-only failure that exits zero without leaking its trace', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_FAILURE: 'plain-failure' } });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'plain-failure', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'plain-failure', invocationId: 'inv-plain-failure', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(events),
    /fixture-sensitive-detail|fixture-package|Authentication required|node_modules|npm ERR!/,
  );
  assert.deepEqual(events.filter((event) => event.type === 'output'), []);
  assert.equal(events.filter((event) => event.type === 'error').length, 1);
  assert.equal(events[0].code, 'codeagent_extension_unavailable');
  assert.match(events[0].message, /未能加载本地扩展/);
  assert.deepEqual(events.at(-1), {
    type: 'done',
    outcome: 'failed',
    errorCode: 'codeagent_extension_unavailable',
  });
});

test('CLI rejects standalone npm auth errors in legacy plain text that exits zero', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_FAILURE: 'plain-npm-error' } });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'plain-npm-error', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'plain-npm-error', invocationId: 'inv-plain-npm-error', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(events),
    /fixture-sensitive-detail|Authentication required|node_modules|npm (?:ERR!|error)/,
  );
  assert.deepEqual(events.filter((event) => event.type === 'output'), []);
  assert.equal(events.filter((event) => event.type === 'error').length, 1);
  assert.equal(events[0].code, 'codeagent_extension_unavailable');
  assert.match(events[0].message, /未能加载本地扩展/);
  assert.deepEqual(events.at(-1), {
    type: 'done',
    outcome: 'failed',
    errorCode: 'codeagent_extension_unavailable',
  });
});

test('CLI reports a real login failure from stdout, stderr-only and chunked stderr without leaking its diagnostic', { timeout: 180_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  for (const failure of ['auth-stdout', 'auth-stderr', 'auth-stderr-chunked', 'result-auth']) {
    h.env.FAKE_CODEAGENT_CLI_FAILURE = failure;
    const sessionId = 'case-' + failure;
    assert.equal(
      (await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context)).ok,
      true,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn']({ sessionId, invocationId: 'turn-' + failure, prompt: 'fixture' }, context),
    );
    assert.doesNotMatch(
      JSON.stringify(events),
      /Authentication required|fixture-sensitive-detail|codeagentcli|loggedIn/,
    );
    const errors = events.filter((event) => event.type === 'error');
    assert.deepEqual(errors.map((event) => event.code), ['codeagent_not_logged_in']);
    assert.equal(errors[0].message, 'CodeAgent 未登录：请在命令行执行 codeagent auth login 完成登录后重试。');
    assert.equal(errors[0].disposition, 'terminal');
    assert.deepEqual(events.at(-1), {
      type: 'done',
      outcome: 'failed',
      errorCode: 'codeagent_not_logged_in',
    });
  }
});

test('CLI does not infer a login failure from a bare exit, lone auth text, npm E401 or a successful answer', { timeout: 180_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  for (const [failure, code, outcome] of [
    ['bare-exit', 'codeagent_cli_exit', 'failed'],
    ['auth-lone', 'codeagent_cli_exit', 'failed'],
    ['auth-warning-success', null, 'completed'],
    ['auth-success-prose', null, 'completed'],
  ]) {
    h.env.FAKE_CODEAGENT_CLI_FAILURE = failure;
    const sessionId = 'case-' + failure;
    assert.equal(
      (await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context)).ok,
      true,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn']({ sessionId, invocationId: 'turn-' + failure, prompt: 'fixture' }, context),
    );
    const errors = events.filter((event) => event.type === 'error');
    assert.deepEqual(errors.map((event) => event.code), code ? [code] : []);
    assert.equal(events.at(-1).outcome, outcome);
    if (failure === 'bare-exit') assert.match(errors[0].message, /未返回任何输出.*启动器/);
    if (code) {
      assert.match(errors[0].message, /1/);
      assert.doesNotMatch(JSON.stringify(events), /Authentication required/);
    }
    if (failure === 'auth-warning-success') {
      assert.deepEqual(events.filter((event) => event.type === 'output'), [
        { type: 'output', text: 'ordinary answer\n' },
      ]);
    }
    if (failure === 'auth-success-prose') {
      assert.deepEqual(events.filter((event) => event.type === 'output'), [
        { type: 'output', text: "Authentication required. Please run 'codeagentcli auth login'\n" },
      ]);
    }
  }
});

test('CLI reports a department external-model refusal as its own typed failure', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 90_000);
  for (const failure of ['external-model-blocked-stderr', 'external-model-blocked-result', 'policy-early', 'policy-initialized']) {
    h.env.FAKE_CODEAGENT_CLI_FAILURE = failure;
    const sessionId = 'case-' + failure;
    assert.equal(
      (await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context)).ok,
      true,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn']({ sessionId, invocationId: 'turn-' + failure, prompt: 'fixture' }, context),
    );
    assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-detail|Authentication required|npm /);
    const errors = events.filter((event) => event.type === 'error');
    assert.deepEqual(errors.map((event) => event.code), ['codeagent_external_model_blocked']);
    assert.equal(
      errors[0].message,
      '当前外部模型不可用：部门已启用外部模型管控。请改用部门允许的内部模型，或联系管理员。',
    );
    assert.equal(errors[0].disposition, 'terminal');
    assert.deepEqual(events.at(-1), {
      type: 'done',
      outcome: 'failed',
      errorCode: 'codeagent_external_model_blocked',
    });
  }
});

test('CLI never treats a nonzero plain-text exit as a completed answer', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, { env: { FAKE_CODEAGENT_CLI_FAILURE: 'plain-exit' } });
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'plain-exit', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'plain-exit', invocationId: 'inv-plain-exit', prompt: 'fixture prompt' },
      context,
    ),
  );
  assert.deepEqual(events.filter((event) => event.type === 'output'), []);
  const error = events.find((event) => event.type === 'error');
  assert.equal(error.code, 'codeagent_cli_exit');
  assert.match(error.message, /7/);
  assert.match(error.message, /未收到完成回执/);
  assert.deepEqual(events.at(-1), { type: 'done', outcome: 'failed', errorCode: 'codeagent_cli_exit' });
});

test('CLI keeps extension diagnostics out of chat and identifies incomplete turns', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  for (const [failure, code] of [
    ['extension', 'codeagent_extension_unavailable'],
    ['truncated', 'codeagent_cli_missing_result'],
    ['exit', 'codeagent_cli_exit'],
    ['warning', null],
  ]) {
    h.env.FAKE_CODEAGENT_CLI_FAILURE = failure;
    const sessionId = 'case-' + failure;
    const opened = await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context);
    assert.equal(opened.ok, true);
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn']({ sessionId, invocationId: 'turn-' + failure, prompt: 'fixture' }, context),
    );
    assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-detail|fixture-package|npm 插件/);
    const errors = events.filter((event) => event.type === 'error');
    assert.deepEqual(errors.map((event) => event.code), code ? [code] : []);
    assert.equal(events.at(-1).outcome, code ? 'failed' : 'completed');
    if (code) {
      assert.equal(errors[0].disposition, 'terminal');
      assert.ok(errors[0].message.length);
      assert.equal(events.at(-1).errorCode, code);
    }
    if (failure === 'exit') assert.match(errors[0].message, /7/);
    if (failure === 'warning') assert.ok(events.some((event) => event.type === 'tool_result'));
    if (failure === 'truncated' || failure === 'exit') {
      assert.ok(events.some((event) => event.type === 'output' && event.text === 'Starting'));
    }
  }
});

test('CLI isolates structured exceptions and never accepts an extension diagnostic as an answer', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  for (const [failure, code, retained] of [
    ['structured', 'codeagent_extension_unavailable', true],
    ['structured-npm-raw', 'codeagent_extension_unavailable', true],
    ['structured-clean', 'error_during_execution', true],
    ['success-diagnostic', 'codeagent_extension_unavailable', false],
  ]) {
    h.env.FAKE_CODEAGENT_CLI_FAILURE = failure;
    const sessionId = 'case-' + failure;
    assert.equal(
      (await h.actions['codeagent-cli.openSession']({ sessionId, instructions: 'fixture' }, context)).ok,
      true,
    );
    const events = await Array.fromAsync(
      h.actions['codeagent-cli.startTurn']({ sessionId, invocationId: 'turn-' + failure, prompt: 'fixture' }, context),
    );
    assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-detail|npm 插件|Authentication required|node_modules/);
    const errors = events.filter((event) => event.type === 'error');
    assert.deepEqual(errors.map((event) => event.code), [code]);
    assert.equal(errors[0].disposition, 'terminal');
    assert.equal(events.at(-1).outcome, 'failed');
    assert.equal(events.at(-1).errorCode, code);
    assert.equal(events.some((event) => event.type === 'output' && event.text === 'kept answer'), retained);
    if (failure === 'structured-clean') assert.match(errors[0].message, /fixture structured failure/);
  }
});

test('CLI emits a success receipt answer when no stream text arrived and preserves Markdown', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  h.env.FAKE_CODEAGENT_CLI_FAILURE = 'success-result-only';
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'success-result-only', instructions: 'fixture' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'success-result-only', invocationId: 'turn-success-result-only', prompt: 'fixture' },
      context,
    ),
  );
  assert.equal(events[0].type, 'native_bound');
  assert.deepEqual(events.slice(1), [
    { type: 'output', text: '## 总结\n\n- 第一项\n  - 缩进子项\n\n    保留代码缩进\n' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('CLI keeps the real answer when a success receipt also carries an extension warning', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  h.env.FAKE_CODEAGENT_CLI_FAILURE = 'success-warning';
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'success-warning', instructions: 'fixture' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'success-warning', invocationId: 'turn-success-warning', prompt: 'fixture' },
      context,
    ),
  );
  assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-detail|npm 插件|Authentication required|node_modules/);
  assert.equal(events[0].type, 'native_bound');
  assert.match(events[0].nativeSessionId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/);
  assert.deepEqual(events.slice(1), [
    { type: 'output', text: 'answer after warning\n' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('CLI fails a turn whose success receipt is followed by a nonzero exit but keeps the answer', { timeout: 120_000 }, async (t) => {
  const h = await activate(t);
  const context = scoped(h, 120_000);
  h.env.FAKE_CODEAGENT_CLI_FAILURE = 'success-exit';
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'success-exit', instructions: 'fixture' }, context)).ok,
    true,
  );
  const events = await Array.fromAsync(
    h.actions['codeagent-cli.startTurn'](
      { sessionId: 'success-exit', invocationId: 'turn-success-exit', prompt: 'fixture' },
      context,
    ),
  );
  assert.ok(events.some((event) => event.type === 'output' && event.text === 'kept answer'));
  const error = events.find((event) => event.type === 'error');
  assert.equal(error.code, 'codeagent_cli_exit');
  assert.match(error.message, /7/);
  assert.match(error.message, /已收到完成回执/);
  assert.deepEqual(events.at(-1), { type: 'done', outcome: 'failed', errorCode: 'codeagent_cli_exit' });
});

test('codeagent-cli cancel aborts the helper process tree', { timeout: 120_000 }, async (t) => {
  const h = await activate(t, {
    env: { FAKE_CODEAGENT_CLI_SLOW: '1' },
  });
  h.env.FAKE_CODEAGENT_CLI_PID_LOG = join(h.root, 'cli-pids.log');
  const context = scoped(h);
  assert.equal(
    (await h.actions['codeagent-cli.openSession']({ sessionId: 'cancel', instructions: 'fixture identity' }, context)).ok,
    true,
  );
  const events = h.actions['codeagent-cli.startTurn'](
    { sessionId: 'cancel', invocationId: 'inv-cancel', prompt: 'fixture prompt' },
    context,
  );
  assert.equal((await events.next()).value.type, 'native_bound');
  assert.deepEqual(await events.next(), { value: { type: 'output', text: 'slow ' }, done: false });
  assert.deepEqual(await h.actions['codeagent-cli.cancel']({ sessionId: 'cancel', invocationId: 'inv-cancel' }), {
    ok: true,
  });
  const rest = await Array.fromAsync(events);
  assert.deepEqual(rest.at(-1), { type: 'done', outcome: 'cancelled' });

  const pids = (await readFile(h.env.FAKE_CODEAGENT_CLI_PID_LOG, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number);
  assert.ok(pids.length >= 1);
  assert.ok(await waitFor(() => pids.every((pid) => !pidAlive(pid)), { timeoutMs: 10_000 }), 'CLI child survived');
});
