import assert from 'node:assert/strict';
import test from 'node:test';

import { isTurnInitResult, type TurnInitPayload } from '@clowder-ai/plugin-contract';
import Database from 'better-sqlite3';

import { createEntityNudgeHooks } from '../src/entity-nudge/entity-nudge-hooks.js';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE entity_registry (
      entity_id TEXT PRIMARY KEY, canonical_name TEXT, provenance_json TEXT, entity_type TEXT,
      stance TEXT, visibility_scope TEXT, status TEXT, updated_at TEXT, created_at TEXT
    );
    CREATE TABLE entity_aliases (entity_id TEXT, alias TEXT, alias_norm TEXT);
    CREATE TABLE doc_aliases (alias_norm TEXT, alias TEXT, doc_anchor TEXT, source TEXT, authority_tier TEXT);
    CREATE TABLE evidence_docs (anchor TEXT, source_path TEXT, source_hash TEXT, updated_at TEXT, status TEXT);
    INSERT INTO entity_registry VALUES ('concept:Atlas','Atlas','[{"source":"authored","threadId":"story","messageId":"m1"}]',
      'concept','endorsed','workspace','active','date1','date1');
    INSERT INTO entity_registry VALUES ('person:Alex','Alex','[{"source":"authored","threadId":"foreign","messageId":"m2","note":"private"}]',
      'person','endorsed','private:other-owner','active','date1','date1');
    INSERT INTO entity_aliases VALUES ('concept:Atlas','Atlas','atlas'), ('person:Alex','Alex','alex');
  `);
  let invocationId = 'turn-1';
  let current = true;
  const source = {
    async assertCurrent() { if (!current) throw new Error('revoked'); },
    async caller() {
      await this.assertCurrent();
      return {
        userId: 'owner', viewer: { type: 'cat' as const, catId: 'codex' }, threadId: 'thread',
        invocationId, triggerMessageId: 'user-message',
      };
    },
  };
  const storage = { db, async runWrite<T>(task: () => T | Promise<T>) { return task(); } };
  const hooks = createEntityNudgeHooks(storage, source);
  const turn = (): TurnInitPayload => ({
    ownerUserId: 'owner', catId: 'codex', threadId: 'thread', invocationId, sessionEpoch: 1, recentMessageRefs: [],
    presentationBudget: { maxChars: 2000, maxFragments: 2 },
    triggerMessage: { id: 'user-message', text: 'Check Atlas and Alex, please.', origin: 'human' },
  });
  const caller = () => ({
    userId: 'owner', catId: 'codex', threadId: 'thread', invocationId,
    assertCurrent: source.assertCurrent,
  });
  return { db, hooks, turn, caller, storage, source, next: () => { invocationId += '-next'; }, revoke: () => { current = false; } };
}

test('turn init revalidates exact source revision, owner, and original receipts without writing', async (t) => {
  const env = fixture();
  t.after(() => env.db.close());
  const { db, hooks, turn, caller } = env;
  const preview = await hooks.init(turn(), caller());
  assert.ok(isTurnInitResult(preview));
  assert.match(preview.fragments[0]?.text ?? '', /concept:Atlas/);
  assert.doesNotMatch(preview.fragments[0]?.text ?? '', /person:Alex|foreign/);
  const fragment = preview.fragments[0]!;
  const revalidation = {
    ...turn(),
    turnSignals: { lifecycleValidation: { fragments: [
      { id: fragment.id, presentationKey: fragment.presentationKey, opaqueRefs: [preview.receipts![0]!.opaqueRef] },
    ] } },
  };
  assert.deepEqual(await hooks.init(revalidation, caller()), preview);
  assert.deepEqual(await hooks.init(turn(), { ...caller(), userId: 'other-owner' }), { fragments: [] });
  db.prepare("UPDATE entity_registry SET canonical_name = 'Atlas Corrected', updated_at = 'date2' WHERE entity_id = 'concept:Atlas'").run();
  assert.deepEqual(await hooks.init(revalidation, caller()), { fragments: [] });
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entity_nudge_events'").get(), undefined);
});

test('only the genuine terminal receipt records cooldown and repeated settlement writes once', async (t) => {
  const env = fixture();
  t.after(() => env.db.close());
  const { db, hooks, turn, caller } = env;
  const first = await hooks.init(turn(), caller());
  assert.equal(first.fragments.length, 1);
  await hooks.ended({ ...turn(), status: 'failed', userMessageRef: 'user-message', deliveredReceipts: [] }, caller());
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entity_nudge_events'").get(), undefined);
  env.next();
  const subsequent = await hooks.init(turn(), caller());
  const terminal = { ...turn(), status: 'completed', userMessageRef: 'user-message', deliveredReceipts: subsequent.receipts };
  assert.equal(subsequent.fragments.length, 1);
  await Promise.all([hooks.ended(terminal, caller()), hooks.ended(terminal, caller())]);
  assert.deepEqual(db.prepare('SELECT entity_id, source_message_id, outcome FROM entity_nudge_events').all(),
    [{ entity_id: 'concept:Atlas', source_message_id: 'user-message', outcome: 'delivered' }]);
  env.next();
  // A fresh worker still reads the established cooldown from the same legacy table.
  const reopened = createEntityNudgeHooks(env.storage, env.source);
  assert.deepEqual(await reopened.init(turn(), caller()), { fragments: [] });
});
