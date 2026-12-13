import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extensionDiagnostic, stripExtensionDiagnostics } from '../../src/cli/adapter.mjs';
import { buildCliChildEnv } from '../../src/config.mjs';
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
      yield { code, signal: null };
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

test('a present CLI with a failing probe is unavailable, not absent', async (t) => {
  const h = await activate(t);
  const failed = join(h.root, 'broken-probe.mjs');
  await writeFile(failed, 'process.exitCode = 1;');
  h.launch.args = [failed];
  const result = await h.actions['codeagent-cli.detect']({}, scoped(h));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'codeagent_cli_unreachable');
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
  assert.deepEqual(await h.actions['codeagent-cli.detect']({}, scoped(h, 30_000)), {
    status: 'login-required',
    version: '1.2616.0',
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });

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
      FAKE_CODEAGENT_CLI_EXPECT_APPEND: 'fixture identity\n\nfixture system',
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
  assert.ok(args.includes('--append-system-prompt-file'));
  assert.deepEqual(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 2), [
    '--add-dir',
    h.root,
  ]);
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
  assert.ok(args.includes('--append-system-prompt-file'));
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
