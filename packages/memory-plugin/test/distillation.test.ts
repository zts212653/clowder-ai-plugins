import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { createDistillation } from '../dist/operations/distillation.js';

test('distillation preserves the old queue, sanitizes public truth, and updates the canonical global index', async (t) => {
  const local = new Database(':memory:');
  const dataDir = mkdtempSync(join(tmpdir(), 'distilled-'));
  const globalDbPath = join(dataDir, 'global_knowledge.sqlite');
  const global = new Database(globalDbPath);
  global.exec('CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY, kind TEXT, status TEXT, title TEXT, summary TEXT, keywords TEXT, updated_at TEXT)');
  global.close();
  local.exec(`
    CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY, title TEXT, kind TEXT, summary TEXT,
      keywords TEXT, generalizable INTEGER, collection_id TEXT, world_id TEXT);
    INSERT INTO evidence_docs VALUES
      ('L101','Fixture Atlas','lesson','Keep Alice from https://example.test/docs in Atlas.',
        '["Atlas","quality"]',NULL,NULL,NULL),
      ('private','Fixture secret','lesson','Only another owner sees this.',NULL,1,'private:other',NULL),
      ('F209','A feature spec','feature','Synthetic feature detail',NULL,1,NULL,NULL),
      ('L102','Second reusable decision','decision','A second candidate.',NULL,1,NULL,NULL);
  `);
  let userId = 'other';
  const store = createDistillation(
    { db: local, async runWrite<T>(task: () => T | Promise<T>) { return task(); } },
    { async caller() { return { userId, viewer: { type: 'user' }, threadId: 't', invocationId: 'i' }; }, async assertCurrent() {} },
    { dataDir, globalDbPath, ownerUserId: 'owner' },
  );
  let truth: string | undefined;
  t.after(() => {
    store.close();
    local.close();
    if (truth) {
      rmSync(truth, { force: true });
      rmdirSync(join(dataDir, 'distilled-truths'));
    }
    rmSync(globalDbPath);
    rmdirSync(dataDir);
  });
  const nominate = { operation: 'distillation.nominate', input: { anchor: 'L101', projectPath: 'C:\\work\\Atlas', personNames: ['Alice'] } };
  assert.deepEqual(await store.dispatch(nominate), { status: 403, error: 'The configured owner is required' });
  userId = 'owner';
  assert.deepEqual(await store.dispatch({ ...nominate, input: { ...nominate.input, anchor: 'private' } }),
    { status: 400, error: 'Anchor "private" not found' });
  const mark = (anchor: string, generalizable: boolean) =>
    store.dispatch({ operation: 'distillation.mark_generalizable', input: { anchor, generalizable } });
  assert.deepEqual(await mark('missing', true), { status: 404, error: 'Anchor "missing" not found' });
  const unsupportedMark = await mark('F209', true);
  assert.ok('status' in unsupportedMark && unsupportedMark.status === 400);
  assert.match(unsupportedMark.error, /cannot be marked generalizable/);
  const unsupportedNomination = await store.dispatch({ ...nominate, input: { ...nominate.input, anchor: 'F209' } });
  assert.ok('status' in unsupportedNomination && unsupportedNomination.status === 400);
  assert.match(unsupportedNomination.error, /not distillable/);

  assert.deepEqual(await mark('L101', true), { ok: true, anchor: 'L101', generalizable: true });
  assert.deepEqual(await mark('L101', false), { ok: true, anchor: 'L101', generalizable: false });
  assert.equal(local.prepare("SELECT generalizable FROM evidence_docs WHERE anchor = 'L101'").pluck().get(), 0);
  assert.deepEqual(await store.dispatch(nominate), {
    status: 400, error: 'Item "L101" is not marked as generalizable',
  });
  await mark('L101', true);
  const candidate = await store.dispatch(nominate);
  assert.ok('id' in candidate && candidate.id);
  assert.deepEqual(await store.dispatch(nominate), candidate);
  assert.deepEqual(await store.dispatch({ operation: 'distillation.candidates', input: {} }), {
    candidates: [{
      id: candidate.id, anchor: 'L101', status: 'pending', sanitizedTitle: 'Fixture [PROJECT]',
      nominatedAt: local.prepare('SELECT nominated_at FROM distillation_candidates').pluck().get(),
    }],
  });
  const second = await store.dispatch({ ...nominate, input: { ...nominate.input, anchor: 'L102' } });
  assert.ok('id' in second && second.id);
  const pending = await store.dispatch({ operation: 'distillation.candidates', input: {} });
  assert.ok('candidates' in pending && pending.candidates);
  assert.deepEqual(pending.candidates.map(({ id }) => id).sort(), [candidate.id, second.id].sort());

  const approval = { operation: 'distillation.review', input: { id: candidate.id, decision: 'approve', reviewerId: 'spoofed' } };
  truth = join(dataDir, 'distilled-truths', `${candidate.id}.md`);
  assert.deepEqual(await store.dispatch(approval), { ok: true, id: candidate.id, decision: 'approve' });
  const text = readFileSync(truth, 'utf8');
  assert.match(text, /approved_by: owner/);
  assert.match(text, /Keep \[PERSON\] from \[URL\] in \[PROJECT\]/);
  assert.doesNotMatch(text, /Alice|example\.test|spoofed/);
  assert.deepEqual(await store.dispatch(approval), { ok: true, id: candidate.id, decision: 'approve' });
  assert.equal(readFileSync(truth, 'utf8'), text);
  const reader = new Database(globalDbPath, { readonly: true });
  try {
    assert.deepEqual(reader.prepare('SELECT anchor, title, status FROM evidence_docs').all(),
      [{ anchor: `distilled:${candidate.id}`, title: 'Fixture [PROJECT]', status: 'active' }]);
  } finally {
    reader.close();
  }
  const afterApproval = await store.dispatch({ operation: 'distillation.candidates', input: {} });
  assert.ok('candidates' in afterApproval && afterApproval.candidates);
  assert.deepEqual(afterApproval.candidates.map(({ id }) => id), [second.id]);
  assert.deepEqual(await store.dispatch({ operation: 'distillation.review', input: { id: second.id, decision: 'reject' } }),
    { ok: true, id: second.id, decision: 'reject' });
  assert.deepEqual(await store.dispatch({ operation: 'distillation.candidates', input: {} }), { candidates: [] });
});
