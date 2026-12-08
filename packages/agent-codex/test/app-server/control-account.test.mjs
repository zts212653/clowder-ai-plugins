import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { verifyControlAccount } from '../../src/app-server/control-account.mjs';

test('control preflight uses only the native configuration and current account endpoints', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-control-account-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = { model_provider: 'openai', sqlite_home: home };
  const managed = { cli_auth_credentials_store: 'file', forced_chatgpt_workspace_id: 'owned-workspace' };
  const cases = [
    { name: 'valid' },
    { name: 'default OAuth endpoint', config: { chatgpt_base_url: 'https://chatgpt.com/backend-api/' } },
    { name: 'managed OAuth endpoint', requirements: { chatgpt_base_url: 'https://chatgpt.com/backend-api/' } },
    { name: 'managed state URI', requirements: { sqlite_home: pathToFileURL(home).href } },
    { name: 'custom OAuth endpoint', config: { chatgpt_base_url: 'https://fixture.invalid/backend-api/' }, conflict: 'chatgpt_base_url' },
    { name: 'managed custom OAuth endpoint', requirements: { chatgpt_base_url: 'https://fixture.invalid' }, conflict: 'chatgpt_base_url' },
    { name: 'custom OpenAI endpoint', config: { openai_base_url: 'https://fixture.invalid' }, conflict: 'openai_base_url' },
    { name: 'custom provider', config: { model_provider: 'custom' }, conflict: 'model_provider' },
    { name: 'foreign SQLite', config: { sqlite_home: join(home, 'other') }, conflict: 'sqlite_home' },
    { name: 'foreign account', auth: 'apiKey', conflict: 'auth_mode' },
    { name: 'managed principal', principal: true, config: managed },
    { name: 'foreign login email', principal: true, config: managed, email: 'foreign@fixture.invalid', conflict: 'account_identity' },
    { name: 'foreign workspace', principal: true, config: { ...managed, forced_chatgpt_workspace_id: 'foreign' }, conflict: 'account_identity' },
    { name: 'managed provider', requirements: { model_provider: 'custom' }, conflict: 'model_provider' },
    { name: 'managed custom definition', requirements: { model_providers: { openai: { base_url: 'https://fixture.invalid' } } }, conflict: 'model_providers.openai_https.base_url' },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const calls = [];
      const check = verifyControlAccount(async (method, params) => {
        calls.push(method);
        if (method === 'config/read') {
          assert.deepEqual(params, { cwd: home, includeLayers: false });
          return { config: { ...config, ...scenario.config } };
        }
        if (method === 'configRequirements/read') return { requirements: scenario.requirements ?? null };
        assert.equal(method, 'account/read');
        assert.deepEqual(params, { refreshToken: false });
        return { account: { type: scenario.auth ?? 'chatgpt', email: scenario.email } };
      }, {
        account: { mode: 'oauth', cwd: home, stateDirectory: home, principalScopeId: scenario.principal ? 'owned-workspace' : undefined },
        ...(scenario.principal && { readCurrentPrincipal: async () => ({ email: 'owner@fixture.invalid' }) }),
      });
      if (scenario.conflict) await assert.rejects(check, new RegExp(scenario.conflict));
      else await check;
      assert.deepEqual(calls, ['config/read', 'configRequirements/read', 'account/read']);
    });
  }
});

test('the declared API credential slot activates before account inspection without a key on the Worker wire', async () => {
  const calls = [];
  await verifyControlAccount(async (method, params) => {
    calls.push(method);
    if (method === 'config/read') return { config: {} };
    if (method === 'configRequirements/read') return { requirements: null };
    if (method === 'clowder/account/activate') {
      assert.deepEqual(params, {});
      return { type: 'apiKey' };
    }
    assert.equal(method, 'account/read');
    return { account: { type: 'apiKey' } };
  }, { account: { mode: 'api_key', cwd: process.cwd(), stateDirectory: process.cwd(), credentialSlot: true } });
  assert.deepEqual(calls, ['config/read', 'configRequirements/read', 'clowder/account/activate', 'account/read']);
});
