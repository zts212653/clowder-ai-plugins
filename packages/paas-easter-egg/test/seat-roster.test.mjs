import { strict as assert } from 'node:assert';
import test from 'node:test';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const passkey = '/PaaS-clowder-ai';

async function activate(f) {
  return entrypoint.create({ rollGold: () => false }).start(f.host);
}

async function saveRecipient(plugin, f, id, recipientHandle = '真实署名') {
  const response = await plugin.actions['paasEasterEgg.api']({
    request: { method: 'POST', path: 'api', body: { threadId: f.threadId, op: 'save', voucherId: id, recipientHandle } },
  }, undefined, f.owner('write'));
  assert.equal(response.status, 200);
  return response;
}

function credential(plugin, f, id) {
  return plugin.actions['paasEasterEgg.credentialHtml']({
    request: { method: 'GET', path: 'credential/' + id, query: { threadId: f.threadId } },
  }, undefined, f.owner('read'));
}

function snapshot(plugin, f) {
  return plugin.actions['paasEasterEgg.api']({
    request: { method: 'POST', path: 'api', body: { threadId: f.threadId, op: 'snapshot' } },
  }, undefined, f.owner('write'));
}

function revisions(f) {
  return [...f.storage.entries()].map(([key, entry]) => [key, entry.revision]);
}

function readCredential(plugin, f, id) {
  return plugin.actions['paasEasterEgg.getCredential']({ voucherId: id }, f.caller('first'));
}

function retrySign(plugin, f, start, roleKey = 'architect', blessing = '收口重试') {
  return plugin.actions['paasEasterEgg.sign']({ voucherId: start.id, roleKey, blessing }, f.caller('first'));
}

async function pendingPair() {
  const f = fixture(['first', 'second'], { notRoutable: null });
  const plugin = await activate(f);
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 2);
  const signed = await retrySign(plugin, f, start, start.myRole, '已签席位原文');
  assert.equal(signed.status, 'pending');
  assert.equal(signed.pendingCount, 1);
  return { f, plugin, start };
}

test('a team of three with only one real participant issues immediately in that same flow', async () => {
  const f = fixture(['first', 'second', 'third'], {
    routableNow: ['first'], routableNotJoined: ['second', 'third'],
  });
  const plugin = await activate(f);
  // A routable-but-not-joined member cannot start or pad the roster.
  await assert.rejects(plugin.actions['paasEasterEgg.start']({ passkey }, f.caller('second')), { status: 409 });

  const before = Date.now();
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 1);
  assert.equal(start.myRole, 'architect');
  assert.equal(start.status, 'pending');

  const issued = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: start.myRole, blessing: '单人真实入场签发',
  }, f.caller());
  assert.equal(issued.status, 'issued');
  assert.equal(issued.pendingCount, 0);
  assert.equal(issued.next, undefined);
  assert.equal(typeof issued.issuedAt, 'number');
  assert.ok(issued.issuedAt >= before && issued.issuedAt <= Date.now() + 1000);
  assert.match(issued.fingerprint, /^[A-F0-9]{12}$/);

  const state = JSON.parse((await snapshot(plugin, f)).body).result;
  assert.equal(state.item.id, start.id);
  assert.equal(typeof state.item.issuedAt, 'number');
  assert.match(state.preview, /class="voucher voucher-card"/);
  assert.match(state.preview, /data-seats="1"/);
  assert.match(state.preview, /1\/1 位成员/);

  await saveRecipient(plugin, f, start.id, '单人真实署名');
  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 200);
  assert.match(download.body, /^<!doctype html>/);
  assert.match(download.body, /<title>Clowder AI 入席凭证 · 单人真实署名<\/title>/);
  assert.match(download.body, /default-src 'none'/);
  assert.match(download.body, /data-seats="1"/);
  assert.match(download.body, /1\/1 位成员/);
  assert.match(download.body, /1\/1 位成员签发/);
  assert.match(download.body, /单人真实入场签发/);
  assert.match(download.body, /核验指纹/);
  assert.doesNotMatch(download.body, /second|third/);
});

test('two real participants issue the two-seat voucher after both sign', async () => {
  const f = fixture(['first', 'second']);
  const plugin = await activate(f);
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 2);
  assert.deepEqual(start.seats.map(seat => seat.role), ['architect', 'reviewer']);

  const first = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'architect', blessing: '两席第一签',
  }, f.caller('first'));
  assert.equal(first.status, 'pending');
  assert.equal(first.pendingCount, 1);
  assert.equal(first.next.catId, 'second');
  assert.equal(first.next.roleKey, 'reviewer');

  const second = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'reviewer', blessing: '两席第二签',
  }, f.caller('second'));
  assert.equal(second.status, 'issued');
  assert.equal(typeof second.issuedAt, 'number');

  await saveRecipient(plugin, f, start.id, '两席真实署名');
  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 200);
  assert.match(download.body, /data-seats="2"/);
  assert.match(download.body, /2\/2 位成员/);
});

test('three real participants issue the three-seat voucher after the relay completes', async () => {
  const f = fixture(['first', 'second', 'third']);
  const plugin = await activate(f);
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 3);
  assert.deepEqual(start.seats.map(seat => seat.role), ['architect', 'reviewer', 'designer']);

  const results = [];
  for (const [index, roleKey] of ['architect', 'reviewer', 'designer'].entries()) {
    results.push(await plugin.actions['paasEasterEgg.sign']({
      voucherId: start.id, roleKey, blessing: '三席第 ' + index + ' 签',
    }, f.caller(['first', 'second', 'third'][index])));
  }
  assert.deepEqual(results.map(result => result.status), ['pending', 'pending', 'issued']);
  assert.equal(typeof results[2].issuedAt, 'number');

  await saveRecipient(plugin, f, start.id, '三席真实署名');
  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 200);
  assert.match(download.body, /data-seats="3"/);
  assert.match(download.body, /3\/3 位成员/);
});

test('a signed member finalizes after pending peers leave, without a new seat blocking issuance', async () => {
  const f = fixture(['first', 'second', 'third', 'fourth'], { routableNow: ['first', 'second', 'third'] });
  const plugin = await activate(f);
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 3);

  const first = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'architect', blessing: '已签席位必须保留',
  }, f.caller('first'));
  assert.equal(first.status, 'pending');
  assert.equal(first.pendingCount, 2);

  // One pending peer becomes unavailable, the other is explicitly reported as
  // not joined, and an unrelated fourth member becomes routable. None may block
  // the retry. Merely dropping "third" from routableNow is not proof of loss.
  f.members.find(member => member.catId === 'second').available = false;
  f.setRoutableNow(['first', 'fourth']);
  f.setRoutableNotJoined(['third']);

  const issued = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'architect', blessing: '重试不得覆盖原签名',
  }, f.caller('first'));
  assert.equal(issued.status, 'issued');
  assert.equal(typeof issued.issuedAt, 'number');
  assert.equal(issued.seats.length, 1);
  assert.equal(issued.seats[0].role, 'architect');
  assert.equal(issued.seats[0].blessing, '已签席位必须保留');
  assert.equal(issued.pendingCount, 0);
  assert.equal(issued.next, undefined);

  await saveRecipient(plugin, f, start.id, '收口真实署名');
  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 200);
  assert.match(download.body, /data-seats="1"/);
  assert.match(download.body, /1\/1 位成员/);
  assert.match(download.body, /已签席位必须保留/);
  assert.doesNotMatch(download.body, /重试不得覆盖原签名|fourth/);
});

test('the signed seat of a two-seat voucher finalizes after its pending partner leaves', async () => {
  const f = fixture(['first', 'second']);
  const plugin = await activate(f);
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 2);

  const signed = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'architect', blessing: '两席唯一已签',
  }, f.caller('first'));
  assert.equal(signed.status, 'pending');
  assert.equal(signed.next.catId, 'second');

  f.members.find(member => member.catId === 'second').available = false;
  f.setRoutableNow(['first']);

  const issued = await plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'architect', blessing: '重复调用保留原签名',
  }, f.caller('first'));
  assert.equal(issued.status, 'issued');
  assert.equal(typeof issued.issuedAt, 'number');
  assert.equal(issued.seats.length, 1);
  assert.equal(issued.seats[0].blessing, '两席唯一已签');
  assert.equal(issued.pendingCount, 0);

  await saveRecipient(plugin, f, start.id, '两席收口署名');
  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 200);
  assert.match(download.body, /data-seats="1"/);
  assert.match(download.body, /1\/1 位成员/);
  assert.match(download.body, /两席唯一已签/);
});

test('a peer missing only from routableNow keeps the voucher pending and the signed text intact', async () => {
  const { f, plugin, start } = await pendingPair();
  f.setRoutableNow(['first']);
  const before = revisions(f);
  const read = await readCredential(plugin, f, start.id);
  assert.deepEqual(revisions(f), before);
  assert.equal(read.status, 'pending');
  assert.equal(read.pendingCount, 1);
  assert.equal(read.myRole, 'architect');
  assert.equal(read.next, undefined);
  assert.equal(read.issuedAt, undefined);
  assert.equal(read.fingerprint, undefined);
  assert.equal(read.seats.length, 2);
  assert.equal(read.seats[1].blessing, undefined);

  const retry = await retrySign(plugin, f, start, read.myRole, '缺失快照不得收口');
  assert.equal(retry.status, 'pending');
  assert.equal(retry.pendingCount, 1);
  assert.equal(retry.seats.length, 2);
  assert.equal(retry.seats[0].blessing, '已签席位原文');
  assert.equal(retry.issuedAt, undefined);
  assert.equal(retry.fingerprint, undefined);
  assert.equal(f.sent.size, 0);

  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 409);
  assert.match(download.body, /未签发 · NOT ISSUED/);
  assert.doesNotMatch(download.body, /class="voucher voucher-card"/);

  // Explicit "not joined" is proof of unreachability, so cleanup may proceed.
  f.setRoutableNotJoined(['second']);
  const issued = await retrySign(plugin, f, start, read.myRole, '确认后收口');
  assert.equal(issued.status, 'issued');
  assert.equal(issued.seats.length, 1);
  assert.equal(issued.seats[0].blessing, '已签席位原文');
  assert.equal(issued.pendingCount, 0);
});

test('a missing member record alone never proves the pending seat is unreachable', async () => {
  const { f, plugin, start } = await pendingPair();
  f.members.splice(f.members.findIndex(member => member.catId === 'second'), 1);
  const retry = await retrySign(plugin, f, start, 'architect', '缺失成员记录不得收口');
  assert.equal(retry.status, 'pending');
  assert.equal(retry.pendingCount, 1);
  assert.equal(retry.seats.length, 2);
  assert.equal(retry.issuedAt, undefined);
  assert.equal(f.sent.size, 0);
});

test('an empty availability value alone never proves the pending seat is unreachable', async () => {
  const { f, plugin, start } = await pendingPair();
  f.members.find(member => member.catId === 'second').available = undefined;
  const retry = await retrySign(plugin, f, start, 'architect', '空可用性不得收口');
  assert.equal(retry.status, 'pending');
  assert.equal(retry.pendingCount, 1);
  assert.equal(retry.seats.length, 2);
  assert.equal(retry.issuedAt, undefined);
  assert.equal(f.sent.size, 0);
});

test('a peer listed both routable and notRoutable stays pending until the snapshot agrees', async () => {
  const { f, plugin, start } = await pendingPair();
  f.setNotRoutable(['second']);
  const conflicting = await retrySign(plugin, f, start, 'architect', '矛盾快照不得收口');
  assert.equal(conflicting.status, 'pending');
  assert.equal(conflicting.pendingCount, 1);
  assert.equal(conflicting.seats.length, 2);
  assert.equal(conflicting.issuedAt, undefined);

  f.setRoutableNow(['first']);
  const issued = await retrySign(plugin, f, start, 'architect', '快照一致后收口');
  assert.equal(issued.status, 'issued');
  assert.equal(issued.seats.length, 1);
  assert.equal(issued.seats[0].blessing, '已签席位原文');
});

test('a caller absent from or unavailable in the current snapshot cannot trigger cleanup', async () => {
  const { f, plugin, start } = await pendingPair();
  f.members.find(member => member.catId === 'second').available = false;
  f.setRoutableNow([]);
  const before = revisions(f);
  await assert.rejects(retrySign(plugin, f, start, 'architect', '快照缺席调用者'), { status: 403 });
  assert.deepEqual(revisions(f), before);

  const read = await readCredential(plugin, f, start.id);
  assert.equal(read.status, 'pending');
  assert.equal(read.issuedAt, undefined);
  assert.equal(read.fingerprint, undefined);

  f.setRoutableNow(['first']);
  const retried = await retrySign(plugin, f, start, 'architect', '恢复后收口');
  assert.equal(retried.status, 'issued');
  assert.equal(retried.seats.length, 1);

  const unavailable = await pendingPair();
  unavailable.f.members.find(member => member.catId === 'first').available = false;
  const beforeUnavailable = revisions(unavailable.f);
  await assert.rejects(
    retrySign(unavailable.plugin, unavailable.f, unavailable.start, 'architect', '不可用调用者'),
    { status: 403 },
  );
  assert.deepEqual(revisions(unavailable.f), beforeUnavailable);
});

test('foreign callers cannot sign another seat and no unsigned voucher can be issued', async () => {
  const f = fixture(['first', 'second', 'third']);
  const plugin = await activate(f);
  const start = await plugin.actions['paasEasterEgg.start']({ passkey }, f.caller());
  assert.equal(start.seats.length, 3);

  await assert.rejects(plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'architect', blessing: '冒名顶替',
  }, f.caller('second')), { status: 403 });
  await assert.rejects(plugin.actions['paasEasterEgg.sign']({
    voucherId: start.id, roleKey: 'reviewer', blessing: '外人插队',
  }, f.caller('outsider')), { status: 403 });

  const revisionBefore = [...f.storage.entries()].map(([key, entry]) => [key, entry.revision]);
  const read = await plugin.actions['paasEasterEgg.getCredential']({ voucherId: start.id }, f.caller());
  const revisionAfter = [...f.storage.entries()].map(([key, entry]) => [key, entry.revision]);
  assert.deepEqual(revisionAfter, revisionBefore);
  assert.equal(read.status, 'pending');
  assert.equal(read.issuedAt, undefined);
  assert.equal(read.seats.filter(seat => seat.blessing !== undefined).length, 0);

  const download = await credential(plugin, f, start.id);
  assert.equal(download.status, 409);
  assert.match(download.body, /未签发 · NOT ISSUED/);
  assert.doesNotMatch(download.body, /class="voucher voucher-card"/);
});
