import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const hook = fileURLToPath(new URL('../hook.mjs', import.meta.url));

test('mcode tracks a login across refresh, without registering credential copies', (t) => {
 const root = mkdtempSync(join(tmpdir(), 'mcode-login-test-'));
 t.after(() => rmSync(root, { recursive: true, force: true }));
 const set = (region, epoch, generation) => {
  const dir = join(root, 'auth', 'prod', region, 'mcode-public');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ records: { fixture: {
   loginEpoch: epoch, generation, accessToken: 'fixture-' + generation, expiresAtMs: Date.now()+120000,
  } }}));
 };
 const run = (action, payload) => {
  const p = spawnSync(process.execPath, [hook], { input: JSON.stringify({ action, configDir: root, payload }), encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout);
  return JSON.parse(p.stdout).result;
 };
 const epoch = '11111111-2222-4333-8444-555555555555';
 set('cn', epoch, 1);
 const first = run('read_live');
 assert.equal(first.accounts.length, 1);
 assert.equal(first.accounts[0].user, first.activeId);
 assert.equal(first.accounts[0].auth, undefined);
 set('cn', epoch, 2);
 assert.deepEqual(run('read_live'), first);
 set('cn', undefined, 3);
 assert.deepEqual(run('read_live'), { accounts: [] });
 rmSync(join(root, 'auth', 'prod', 'cn', 'mcode-public', 'auth.json'));
 set('en', epoch, 2);
 assert.notEqual(run('read_live').activeId, first.activeId);
 for (const payload of [{ isActive: false, account: first.accounts[0] }, { isActive: true, account: first.accounts[0] }]) {
  const { quota, markLapsed } = run('probe_quota', payload);
  assert.equal(markLapsed, false);
  assert.deepEqual(quota.windows, []);
  assert.match(quota.error, /额度未知/);
 }
 rmSync(join(root, 'auth'), { recursive: true, force: true });
 set('jp', epoch, 1);
 const unknownLive = run('read_live');
 assert.equal(unknownLive.accounts.length, 1);
 const unknownQuota = run('probe_quota', { isActive: true, account: unknownLive.accounts[0] });
 assert.equal(unknownQuota.markLapsed, false);
 assert.deepEqual(unknownQuota.quota.windows, []);
 assert.match(unknownQuota.quota.error, /未知的 MiniMax 登录区域/);
});
