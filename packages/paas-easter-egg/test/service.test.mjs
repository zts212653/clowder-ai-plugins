import { strict as assert } from 'node:assert';
import test from 'node:test';
import { fixture } from './fixture.mjs';
import { createService } from '../dist/service.js';
import { scenarioBatch } from '../dist/scenarios.js';
import { goldProbabilityPercent } from '../dist/types.js';

const passkey = '/PaaS-clowder-ai';
const roles = ['architect', 'reviewer', 'designer'];

test('accepts exactly the passphrase, requires the true human origin, and is idempotent by the original message ID', async () => {
  const f = fixture();
  const service = createService(f.host);
  for (const invalid of ['/paas-clowder-ai', passkey + ' now', '', 1]) {
    await assert.rejects(service.start({ passkey: invalid }, f.caller()), { status: 400 });
  }
  f.message.content = passkey + '-suffix';
  await assert.rejects(service.start({ passkey }, f.caller()), { status: 403 });
  f.message.content = passkey;
  f.message.from = { kind: 'agent' };
  await assert.rejects(service.start({ passkey }, f.caller()), { status: 403 });
  f.message.from = { kind: 'user', userId: f.userId };
  const first = await service.start({ passkey: ' ' + passkey + ' ' }, f.caller());
  f.message.timestamp += 60_000;
  const duplicate = await service.start({ passkey }, f.caller());
  assert.equal(first.id, duplicate.id);
  for (const [index, content] of ['@布偶猫 ' + passkey, '@all ' + passkey, passkey + ' 我想做算子调优'].entries()) {
    f.message.content = content;
    const next = await service.start({ passkey }, f.caller(undefined, 'trigger-' + index));
    assert.notEqual(first.id, next.id);
  }
  assert.equal(f.storage.size, 4);
});

for (const available of [1, 2, 3, 4]) {
  test(available + ' available members complete actual signatures with up to three seats', async () => {
    const ids = ['codeagent', 'second', 'third', 'fourth'].slice(0, available);
    const f = fixture(ids);
    const service = createService(f.host);
    const start = await service.start({ passkey }, f.caller());
    const count = Math.min(available, 3);
    assert.equal(start.seats.length, count);
    assert.equal(start.myRole, 'architect');
    let result = start;
    for (const [index, cat] of ids.slice(0, count).entries()) {
      assert.equal(result.next.catId, cat);
      result = await service.sign({
        voucherId: start.id, roleKey: roles[index], blessing: '寄语 ' + index,
      }, f.caller(cat));
      assert.equal(result.status, index === count - 1 ? 'issued' : 'pending');
    }
    assert.match(result.fingerprint, /^[A-F0-9]{12}$/);
    assert.equal(result.next, undefined);
    assert.equal(result.seats.filter(seat => seat.blessing).length, count);
    assert.doesNotMatch(JSON.stringify(result), /codeagent|second|third|fourth/i);
  });
}

test('parallel signers retry an unapplied CAS and preserve all signatures', async () => {
  const ids = ['first', 'second', 'third'];
  const f = fixture(ids);
  const service = createService(f.host);
  const start = await service.start({ passkey }, f.caller());
  f.forceConflict();
  await Promise.all(ids.map((cat, index) => service.sign({
    voucherId: start.id, roleKey: roles[index], blessing: '并发寄语 ' + index,
  }, f.caller(cat))));
  const result = await service.read({ voucherId: start.id }, f.caller());
  assert(f.conflicts > 0);
  assert.equal(result.status, 'issued');
  assert.deepEqual(result.seats.map(seat => seat.blessing), ['并发寄语 0', '并发寄语 1', '并发寄语 2']);
});

test('an empty default read returns a distinguishable unsigned state with no credential fields', async () => {
  const f = fixture();
  const service = createService(f.host);
  const result = await service.read({}, f.caller());
  assert.equal(result.status, 'unsigned');
  assert.equal(result.id, undefined);
  assert.equal(result.number, undefined);
  assert.equal(result.issuedAt, undefined);
  assert.equal(result.fingerprint, undefined);
  assert.equal(result.seats, undefined);
  assert.equal(result.unsigned.code, 'awaiting');
  assert.equal(result.unsigned.reason, '尚未收到签发结果。');
  assert.match(result.unsigned.retry, /重新检查/);
  assert.match(result.unsigned.retry, /重新发送.*PaaS-clowder-ai/);
  await assert.rejects(service.read({ voucherId: 'paas-' + 'a'.repeat(32) }, f.caller()), { status: 404 });
});

test('disabled pending members do not hold up a previously signed member or authorize a foreign signer', async () => {
  const f = fixture(['first', 'second', 'third']);
  const service = createService(f.host);
  const start = await service.start({ passkey }, f.caller());
  const sign = { voucherId: start.id, roleKey: 'architect', blessing: '原始寄语' };
  await assert.rejects(service.sign(sign, f.caller('other')), { status: 403 });
  assert.equal((await service.sign(sign, f.caller())).status, 'pending');
  f.members.slice(1).forEach(member => { member.available = false; });
  const result = await service.sign({ ...sign, blessing: '重复调用' }, f.caller());
  assert.equal(result.status, 'issued');
  assert.deepEqual(result.seats.map(seat => seat.blessing), ['原始寄语']);
  await assert.rejects(service.read({ voucherId: start.id }, { ...f.caller(), threadId: 'elsewhere' }), { status: 404 });
});

test('20 optional scenarios appear once across five batches and cycle', () => {
  const batches = Array.from({ length: 5 }, (_, index) => scenarioBatch(index + 1));
  assert(batches.every(batch => batch.items.length === 4 && batch.totalBatches === 5 && batch.note.includes('选做不限题')));
  assert.deepEqual(batches.map(batch => batch.nextBatch), [2, 3, 4, 5, 1]);
  assert.equal(new Set(batches.flatMap(batch => batch.items.map(item => item.id))).size, 20);
  assert.deepEqual(batches[0].items.map(item => item.feature), ['F311', 'F031', 'F309', 'F318']);
  assert.throws(() => scenarioBatch(6), { status: 400 });
});

test('1% gold edition rolls once on creation, persists across relay/re-reads, and reads legacy vouchers as standard', async () => {
  assert.equal(goldProbabilityPercent, 1);

  let rolls = 0;
  const fGold = fixture(['first', 'second']);
  const goldService = createService(fGold.host, {
    rollGold() {
      rolls++;
      return true;
    },
  });
  const startGold = await goldService.start({ passkey }, fGold.caller());
  assert.equal(startGold.edition, 'gold');
  assert.equal(rolls, 1);
  // Idempotent re-start on the same message must not re-roll.
  const duplicateGold = await goldService.start({ passkey }, fGold.caller());
  assert.equal(duplicateGold.edition, 'gold');
  assert.equal(rolls, 1);

  const signed1 = await goldService.sign({ voucherId: startGold.id, roleKey: 'architect', blessing: '架构签发金卡' }, fGold.caller('first'));
  assert.equal(signed1.edition, 'gold');
  const signed2 = await goldService.sign({ voucherId: startGold.id, roleKey: 'reviewer', blessing: '复核确认金卡' }, fGold.caller('second'));
  assert.equal(signed2.edition, 'gold');
  assert.equal(signed2.status, 'issued');
  assert.equal((await goldService.read({ voucherId: startGold.id }, fGold.caller())).edition, 'gold');

  const fStd = fixture(['solo']);
  const stdService = createService(fStd.host, { rollGold: () => false });
  const startStd = await stdService.start({ passkey }, fStd.caller());
  assert.equal(startStd.edition, 'standard');
  const [storedKey] = fStd.storage.keys();
  const legacy = { ...fStd.storage.get(storedKey).value };
  delete legacy.edition;
  fStd.storage.set(storedKey, { revision: 9, value: legacy });
  assert.equal((await stdService.read({ voucherId: startStd.id }, fStd.caller())).edition, 'standard');
});
