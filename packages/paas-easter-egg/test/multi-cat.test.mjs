import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import entrypoint from '../dist/index.js';
import { fixture } from './fixture.mjs';

const start = 'paasEasterEgg.start';
const sign = 'paasEasterEgg.sign';
const credential = 'paasEasterEgg.credentialHtml';
const api = 'paasEasterEgg.api';
const ids = ['architect', 'builder', 'checker'];

async function campaign() {
  const f = fixture(ids);
  const active = await entrypoint.create({ rollGold: () => false }).start(f.host);
  const post = body =>
    active.actions[api](
      { request: { method: 'POST', path: 'api', body: { threadId: f.threadId, ...body } } },
      undefined,
      f.owner('write'),
    );
  const get = (path) =>
    active.actions[credential]({ request: { method: 'GET', path, query: { threadId: f.threadId } } }, undefined, f.owner('read'));
  return { f, active, post, get };
}

test('snapshot falls back to the current session newest voucher for a stale cross-session id', async () => {
  const { f, active, post } = await campaign();
  const started = await active.actions[start]({ passkey: '/PaaS-clowder-ai' }, f.caller(ids[0]));
  void started;
  const stale = 'paas-' + 'a'.repeat(32);
  const snapshot = await post({ op: 'snapshot', voucherId: stale });
  assert.equal(snapshot.status, 200);
  const payload = JSON.parse(snapshot.body).result;
  assert.equal(payload.selectedId, started.id);
  assert.equal(payload.item.id, started.id);
  active.stop();
});

test('snapshot in an empty session ignores a stale cross-session voucher id and returns 200 empty state', async () => {
  const { active, post } = await campaign();
  const stale = 'paas-' + 'b'.repeat(32);
  const snapshot = await post({ op: 'snapshot', voucherId: stale });
  assert.equal(snapshot.status, 200);
  const payload = JSON.parse(snapshot.body).result;
  assert.equal(payload.items.length, 0);
  assert.equal(payload.item, null);
  assert.equal(payload.selectedId, null);
  // Non-snapshot operations still fail closed on an unknown id.
  const select = await post({ op: 'select', voucherId: stale });
  assert.equal(select.status, 404);
  active.stop();
});

test('finalize keeps only the two genuinely signed seats out of three', async () => {
  const { f, active, post, get } = await campaign();
  const started = await active.actions[start]({ passkey: '/PaaS-clowder-ai' }, f.caller(ids[0]));
  assert.equal(started.seats.length, 3);
  await active.actions[sign](
    { voucherId: started.id, roleKey: started.seats[0].role, blessing: '第一席真实寄语' },
    f.caller(ids[0]),
  );
  const afterFirst = JSON.parse((await post({ op: 'snapshot', voucherId: started.id })).body).result;
  assert.equal(afterFirst.signedSeats, 1);
  assert.equal(afterFirst.totalSeats, 3);
  await active.actions[sign](
    { voucherId: started.id, roleKey: started.seats[1].role, blessing: '第二席真实寄语' },
    f.caller(ids[1]),
  );
  const pending = JSON.parse((await post({ op: 'snapshot', voucherId: started.id })).body).result;
  assert.equal(pending.item.issuedAt, undefined);
  assert.equal(pending.signedSeats, 2);
  assert.equal(pending.totalSeats, 3);

  const finalized = await post({ op: 'finalize', voucherId: started.id });
  assert.equal(finalized.status, 200);
  const result = JSON.parse(finalized.body).result;
  assert.equal(result.status, 'issued');
  assert.equal(result.signedSeats, 2, 'only the two real signatures survive');
  const saved = await post({ op: 'save', voucherId: started.id, recipientHandle: '验证者' });
  assert.equal(saved.status, 200);
  const download = await get('credential/' + started.id);
  assert.equal(download.status, 200);
  assert.match(download.body, /第一席真实寄语/);
  assert.match(download.body, /第二席真实寄语/);
  const snapshot = JSON.parse((await post({ op: 'snapshot', voucherId: started.id })).body).result;
  assert.ok(snapshot.item.issuedAt);
  assert.equal(snapshot.item.seats.length, 2);
  assert.ok(snapshot.item.seats.every(seat => seat.blessing));
  active.stop();
});

test('the panel entry uses a real theme icon and a subtitle', async () => {
  const pdl = parse(await readFile(new URL('../console/pdl.yaml', import.meta.url), 'utf8'));
  const node = pdl.inserts[0].node;
  assert.equal(node.icon, 'star');
  assert.ok(node.sub && node.sub.trim().length > 0);
  const icons = await readFile(
    new URL('../../../../pr-host-usability/packages/web/public/pdl/library/icons.js', import.meta.url),
    'utf8',
  ).catch(() => '');
  // The sibling Host checkout is absent in plugin-only CI; the icon name is asserted above.
  if (icons) assert.match(icons, /^\s*star:/m);
});
