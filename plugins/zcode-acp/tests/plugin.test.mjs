// The Clowder side of the plugin: hook protocol, credential files, and what ZCode does with them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BridgeConfigError, DEFAULT_ZCODE_CLI, collectProviderRules, prepareDataDir, readProviderFile, writePrivateJson } from '../src/zcode-runtime.mjs';
import { startBridge, textOf } from './helpers/acp-client.mjs';
import { startFakeModel } from './helpers/fake-model.mjs';

const HOOK = fileURLToPath(new URL('../hook.mjs', import.meta.url));
const ACCOUNT_HOME = fileURLToPath(new URL('./helpers/account-home.mjs', import.meta.url));
const STUB_MCP = fileURLToPath(new URL('./helpers/stub-mcp-server.mjs', import.meta.url));

function callHook(request) {
  const run = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(request), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const hook = (action, configDir, payload = {}, extra = {}) => {
  const reply = callHook({ action, configDir, payload, ...extra });
  assert.equal(reply.ok, true, reply.error);
  return reply.result;
};
const provider = (fields) => ({
  id: 'p1', name: 'P1', preset: 'custom', protocol: 'anthropic-messages', baseUrl: 'https://example.invalid', models: ['m1'],
  targets: { 'zcode-acp': true }, keys: [{ id: 'k1', apiKey: 'key-one', active: true }], ...fields,
});

describe('hook', () => {
  let root;
  let dir;
  let count = 0;
  before(() => (root = mkdtempSync(join(tmpdir(), 'zcode-hook-'))));
  beforeEach(() => mkdirSync((dir = join(root, `data-${count++}`))));
  after(() => rmSync(root, { recursive: true, force: true }));

  test('a bare key is a BigModel Coding Plan key; JSON picks another template', () => {
    assert.deepEqual(hook('parse_account', dir, { raw: ' abc.def \n' }).auth, { apiKey: 'abc.def', template: 'bigmodel-api' });
    const intl = hook('parse_account', dir, { raw: '{"template":"zai-api","apiKey":"abc"}', alias: 'intl' });
    assert.deepEqual(intl.auth, { apiKey: 'abc', template: 'zai-api' });
    assert.equal(intl.alias, 'intl');
  });

  test('a malformed credential is refused without echoing it', () => {
    for (const raw of ['', 'two words', '{"apiKey":"SECRET"', '{"template":"zai-api"}', '{"apiKey":"SECRET","baseUrl":"https://x.invalid"}']) {
      const reply = callHook({ action: 'parse_account', configDir: dir, payload: { raw } });
      assert.equal(reply.ok, false, raw);
      assert.doesNotMatch(reply.error, /SECRET/);
    }
  });

  test('write_live is read back as the same account, owner-only on disk', () => {
    assert.equal(hook('check_auth', dir).state, 'logged_out');
    assert.deepEqual(hook('read_live', dir), { accounts: [], activeId: '' });
    const account = hook('parse_account', dir, { raw: 'abc' });
    hook('write_live', dir, { account });
    const live = hook('read_live', dir);
    assert.equal(live.activeId, account.user);
    assert.deepEqual(live.accounts[0].auth, account.auth);
    assert.deepEqual(hook('check_auth', dir), { state: 'logged_in', account: 'BigModel Coding Plan' });
    assert.equal(statSync(join(dir, 'clowder-account.json')).mode & 0o777, 0o600);
  });

  test('an api-key file written by hand counts as the live account', () => {
    writeFileSync(join(dir, 'api-key'), 'abc\n');
    assert.deepEqual(hook('read_live', dir).accounts[0].auth, { apiKey: 'abc', template: 'bigmodel-api' });
  });

  test('sync writes only providers aimed at ZCode, with the active key', () => {
    const keys = [{ id: 'a', apiKey: 'old' }, { id: 'b', apiKey: 'new', active: true }];
    const { owned } = hook('sync_providers', dir, {
      targetId: 'zcode-acp',
      providers: [
        provider({ id: 'one', keys }),
        provider({ id: 'other', targets: { pi: true } }),
        provider({ id: 'zai', protocol: 'openai-completions', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', models: ['glm-5'] }),
      ],
    });
    assert.deepEqual(owned, ['clowder-one', 'clowder-zai']);
    const [one, zai] = readProviderFile(join(dir, 'clowder-providers.json'));
    assert.deepEqual(one, { id: 'clowder-one', name: 'P1', apiKey: 'new', baseUrl: 'https://example.invalid', apiType: 'anthropic-messages', models: ['m1'] });
    assert.deepEqual(zai, { id: 'clowder-zai', name: 'P1', apiKey: 'key-one', template: 'bigmodel-api' });
    hook('sync_providers', dir, { targetId: 'zcode-acp', providers: [] });
    assert.equal(existsSync(join(dir, 'clowder-providers.json')), false, 'unsynced keys do not stay on disk');
  });

  test('a look-alike host does not get the Coding Plan template', () => {
    hook('sync_providers', dir, { providers: [provider({ baseUrl: 'https://open.bigmodel.cn.example.invalid/api/coding' })] });
    assert.equal(readProviderFile(join(dir, 'clowder-providers.json'))[0].template, undefined);
  });

  test('a provider ZCode cannot use fails the whole sync and changes nothing, as Clowder then discards the save', () => {
    const file = join(dir, 'clowder-providers.json');
    hook('sync_providers', dir, { providers: [provider({ id: 'kept' })] });
    const before = readFileSync(file, 'utf8');
    for (const providers of [[provider({ id: 'kept', name: 'Empty', models: [] })], [provider({ name: 'Empty', models: [] }), provider({ id: 'fine' })]]) {
      const reply = callHook({ action: 'sync_providers', configDir: dir, payload: { providers } });
      assert.equal(reply.ok, false);
      assert.match(reply.error, /Empty/);
      assert.equal(readFileSync(file, 'utf8'), before);
    }
  });

  test('no key is written when the data directory leads into the desktop data', () => {
    const home = join(root, `home-${count}`);
    mkdirSync(join(home, '.zcode'), { recursive: true });
    const linked = join(root, `linked-${count}`);
    symlinkSync(join(home, '.zcode'), linked);
    const account = { auth: { apiKey: 'SECRET', template: 'zai-api' } };
    for (const [action, payload] of [['write_live', { account }], ['sync_providers', { providers: [provider()] }]]) {
      const run = spawnSync(process.execPath, ['--import', ACCOUNT_HOME, HOOK], {
        input: JSON.stringify({ action, configDir: linked, payload }),
        encoding: 'utf8',
        env: { ...process.env, ZCODE_ACP_TEST_ACCOUNT_HOME: home },
      });
      assert.equal(JSON.parse(run.stdout).ok, false, action);
      assert.deepEqual(readdirSync(join(home, '.zcode')), [], `${action} wrote nothing`);
    }
  });

  test('a planted link next to a private file is not written through', () => {
    const file = join(dir, 'private.json');
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'untouched');
    symlinkSync(victim, `${file}.${process.pid}.tmp`);
    symlinkSync(victim, file);
    writePrivateJson(file, { secret: 1 });
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { secret: 1 });
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  test('a bound member uses only its own key, which stays out of the environment', () => {
    const profileDir = join(root, 'profile');
    const bound = hook('prepare_provider_runtime', dir, { profileDir, provider: provider(), key: { id: 'k2', apiKey: 'member-key' } });
    assert.doesNotMatch(JSON.stringify(bound), /member-key/);
    writeFileSync(join(dir, 'api-key'), 'shared-key');
    const builtinConfig = { config: { providerConfigRules: { templateRules: [{ templateId: 'bigmodel-api', config: {} }] } } };
    const { rules } = collectProviderRules({ env: bound.extraEnv, options: { providerTemplate: 'bigmodel-api' }, dataDir: dir, builtinConfig });
    assert.deepEqual(rules.map((rule) => rule.config.access.apiKey), ['member-key']);
    rmSync(bound.extraEnv.ZCODE_ACP_PROVIDER_FILE);
    assert.throws(() => collectProviderRules({ env: bound.extraEnv, dataDir: dir, builtinConfig }), BridgeConfigError, 'no silent fallback to the shared key');
  });

  test('a broken provider file is reported without its content', () => {
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{"providers":[{"apiKey":"SECRET"');
    assert.throws(() => readProviderFile(file), (error) => error instanceof BridgeConfigError && !error.message.includes('SECRET'));
  });
});

test('the same Clowder library skill linked into the desktop and the bridge home is not shared storage', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-skills-'));
  try {
    const home = join(root, 'home');
    const dir = join(root, 'data');
    const skill = join(root, 'library', 'skills', 'demo');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'demo');
    for (const base of [home, dir]) {
      mkdirSync(join(base, '.zcode', 'skills'), { recursive: true });
      symlinkSync(skill, join(base, '.zcode', 'skills', 'demo'));
      symlinkSync(join(skill, 'SKILL.md'), join(base, '.zcode', 'AGENTS.md'));
    }
    assert.equal(prepareDataDir(dir, { home }), dir);
    // The exemption covers those two entries only.
    symlinkSync(skill, join(home, '.zcode', 'v2'));
    symlinkSync(skill, join(dir, '.zcode', 'v2'));
    assert.throws(() => prepareDataDir(dir, { home }), BridgeConfigError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const skip = existsSync(DEFAULT_ZCODE_CLI) ? false : 'ZCode.app is not installed';
describe('launched the way Clowder launches it', { skip, timeout: 300_000 }, () => {
  let root;
  let dir;
  let first;
  let second;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'zcode-launch-'));
    dir = join(root, 'data');
    mkdirSync(join(dir, '.zcode', 'cli'), { recursive: true });
    mkdirSync(join(root, 'work'));
    [first, second] = await Promise.all([startFakeModel({ apiKey: 'key-first' }), startFakeModel({ apiKey: 'key-second' })]);
  });
  after(async () => {
    await Promise.all([first?.close(), second?.close()]);
    rmSync(root, { recursive: true, force: true });
  });
  const launch = (env) => {
    const { binary, args } = hook('resolve_launch', dir, {}, { binPath: DEFAULT_ZCODE_CLI });
    assert.equal(binary, process.execPath);
    return startBridge({ args: args.slice(1), env: { ZCODE_ACP_API_KEY: '', ...env }, accountHome: join(root, 'home') });
  };
  const open = async (bridge) => {
    await bridge.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    return bridge.request('session/new', { cwd: join(root, 'work'), mcpServers: [] });
  };
  const ask = async (bridge, sessionId) => {
    const from = bridge.updates.length;
    await bridge.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] });
    return textOf(bridge.updatesFor(sessionId, from));
  };

  test('without a key the error says where to add one', async () => {
    const bridge = launch();
    try {
      await assert.rejects(open(bridge), /no provider API key; add one in Clowder/);
    } finally {
      await bridge.close();
    }
  });

  test('probe_models lists every model with its own thinking levels, and leaves no key behind', () => {
    const same = (id, fake) => provider({ id, name: id.toUpperCase(), baseUrl: fake.baseUrl, models: ['shared', `only-${id}`] });
    hook('sync_providers', dir, { targetId: 'zcode-acp', providers: [same('one', first), same('two', second)] });
    const probed = hook('probe_models', dir, {}, { binPath: DEFAULT_ZCODE_CLI });
    assert.deepEqual(probed.options.map((option) => [option.id, option.group]), [
      ['clowder-one/shared', 'ONE'], ['only-one', 'ONE'], ['clowder-two/shared', 'TWO'], ['only-two', 'TWO'],
    ]);
    assert.ok(probed.options.every((option) => option.effortLevels.includes(option.defaultEffort)));
    assert.equal(probed.defaultModel, 'clowder-one/shared');
    assert.deepEqual(readdirSync(join(dir, 'zcode-acp', 'run')), []);
    assert.equal(first.requests.length + second.requests.length, 0, 'probing costs no model request');
  });

  test('synced providers are selectable, each reached with its own key; a bound member sees only its own', async () => {
    first.setScript([{ text: 'FROM-FIRST' }]);
    second.setScript([{ text: 'FROM-SECOND' }]);
    const one = provider({ id: 'one', baseUrl: first.baseUrl, models: ['m-first'], keys: [{ id: 'k', apiKey: 'key-first' }] });
    const two = provider({ id: 'two', baseUrl: second.baseUrl, models: ['m-second'], keys: [{ id: 'k', apiKey: 'key-second' }] });
    hook('sync_providers', dir, { targetId: 'zcode-acp', providers: [one, two] });
    const bridge = launch();
    try {
      const session = await open(bridge);
      const model = session.configOptions.find((option) => option.id === 'model');
      assert.deepEqual(model.options.map((option) => option.value).sort(), ['["clowder-one","m-first"]', '["clowder-two","m-second"]']);
      for (const [value, reply, fake] of [['["clowder-one","m-first"]', 'FROM-FIRST', first], ['["clowder-two","m-second"]', 'FROM-SECOND', second]]) {
        await bridge.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value });
        assert.equal(await ask(bridge, session.sessionId), reply);
        assert.ok(fake.requests.length > 0 && fake.requests.every((request) => request.apiKeyMatches), 'own key only');
      }
    } finally {
      await bridge.close();
    }
    const { extraEnv } = hook('prepare_provider_runtime', dir, { profileDir: join(root, 'profile'), provider: two, key: two.keys[0] });
    const bound = launch(extraEnv);
    try {
      const session = await open(bound);
      const model = session.configOptions.find((option) => option.id === 'model');
      assert.deepEqual(model.options.map((option) => option.value), ['["clowder-two","m-second"]']);
      assert.equal(await ask(bound, session.sessionId), 'FROM-SECOND');
      const chosen = await bound.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: 'clowder-one/m-second' });
      assert.equal(chosen.configOptions.find((option) => option.id === 'model').currentValue, '["clowder-two","m-second"]');
    } finally {
      await bound.close();
    }
  });

  test('ZCode reads the instructions, skills and MCP servers Clowder writes to the library paths', async () => {
    const { library } = JSON.parse(readFileSync(new URL('../clowder-plugin.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, library.instructions), 'INSTRUCTION-MARKER');
    const skill = join(root, 'library', 'demo-skill');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: demo-skill\ndescription: SKILL-MARKER\n---\nbody\n');
    mkdirSync(join(dir, library.skillsDir), { recursive: true });
    symlinkSync(skill, join(dir, library.skillsDir, 'demo-skill'));
    const config = join(dir, library.mcpPath);
    const existing = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')) : {};
    writeFileSync(config, JSON.stringify({ ...existing, mcp: { servers: { stub: { type: 'stdio', command: process.execPath, args: [STUB_MCP], env: { STUB_MCP_INIT_DELAY_MS: '700' } } } } }));
    hook('sync_providers', dir, { targetId: 'zcode-acp', providers: [provider({ baseUrl: first.baseUrl, keys: [{ id: 'k', apiKey: 'key-first' }] })] });
    first.requests.length = 0;
    first.setScript([{ tool: { name: 'mcp__stub__echo', input: { text: 'MCP-MARKER' } } }, { text: 'done' }]);
    const bridge = startBridge({
      args: hook('resolve_launch', dir, {}, { binPath: DEFAULT_ZCODE_CLI }).args.slice(1),
      env: { ZCODE_ACP_API_KEY: '' },
      accountHome: join(root, 'home'),
      onPermission: ({ options }) => ({ outcome: { outcome: 'selected', optionId: options.find((option) => option.kind.startsWith('allow')).optionId } }),
    });
    try {
      const session = await open(bridge);
      assert.equal(await ask(bridge, session.sessionId), 'done');
      const sent = JSON.stringify(first.requests);
      for (const marker of ['INSTRUCTION-MARKER', 'SKILL-MARKER']) assert.ok(sent.includes(marker), `${marker} reached the model`);
      const results = JSON.stringify(first.requests.at(-1).messages.filter((message) => message.role === 'user'));
      assert.match(results, /MCP-MARKER/, 'the MCP tool ran');
      assert.ok(first.requests[0].tools.includes('mcp__stub__echo'), 'already in the first request, although the server starts slowly');
    } finally {
      await bridge.close();
    }
  });
});
