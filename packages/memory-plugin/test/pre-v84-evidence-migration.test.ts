import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import Database from 'better-sqlite3';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import type { MemoryHostPorts } from '../src/host-port.js';

async function historicalFixture(t: TestContext, version: 24 | 41) {
  const directory = await mkdtemp(join(tmpdir(), 'memory-pre-v84-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'evidence.sqlite');
  const connect = () => new Database(path, { nativeBinding: memorySqliteBinding() });
  const draft = connect();
  draft.exec(await readFile(new URL(`./fixtures/pre-v84-evidence-v${version}.sql`, import.meta.url), 'utf8'));
  const options = (allowProvision?: boolean) =>
    ({
      memoryDatabase: { canonicalPath: path, storageFormat: 1, allowProvision },
      memoryData: { dataDir: directory, eventDbPath: ':memory:' },
    }) as MemoryHostPorts;
  return { draft, connect, options, path };
}

async function fingerprint(path: string) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

test('authorized V24 upgrade restores recall and FTS, preserving historic markers and Scheduler schema', async (t) => {
  const { draft, options, path, connect } = await historicalFixture(t, 24);
  draft.exec(`DROP TRIGGER evidence_docs_ai; DROP TRIGGER evidence_docs_ad; DROP TRIGGER evidence_docs_au;
    DROP TABLE evidence_fts;
    CREATE VIRTUAL TABLE evidence_fts USING fts5(title,summary,content=evidence_docs,content_rowid=rowid);

    INSERT INTO evidence_docs(anchor,kind,status,title,summary,keywords,updated_at)
    VALUES ('old-anchor','decision','active','Earlier title','Earlier summary','legacykeyword','2026-01-02');
    INSERT INTO evidence_fts(rowid,title,summary) SELECT rowid,title,summary FROM evidence_docs;

    INSERT INTO task_trajectories(trajectory_id,invocation_id,thread_id,cat_id,created_at,updated_at)
    VALUES ('trajectory','invocation','old-thread','reviewer',1,1);
    INSERT INTO recall_events(recall_id,cat_id,invocation_id,tool_name,query,candidates_json,consumed_json,timestamp)
    VALUES ('legacy-recall','reviewer','invocation','search_evidence','old','[]','[{"anchor":"old-anchor"}]',1);

    INSERT INTO task_run_ledger(task_id,subject_key,outcome,duration_ms,started_at)
    VALUES ('legacy-task','old-subject','succeeded',9,'2026-01-02');`);
  const prior = draft.prepare('SELECT version,applied_at FROM schema_version ORDER BY version').all();
  const scheduler = draft.prepare('SELECT * FROM task_run_ledger').all();
  const schedulerShape = draft
    .prepare("SELECT name,sql FROM sqlite_schema WHERE tbl_name='task_run_ledger' ORDER BY name")
    .all();
  draft.close();

  const v24 = await fingerprint(path);
  await assert.rejects(openMemoryStorage(options()), /requires the V84 evidence layout/);
  assert.equal(await fingerprint(path), v24);

  const storage = await openMemoryStorage(options(true));
  try {
    const db = storage.db;
    assert.deepEqual(
      db.prepare('SELECT version,applied_at FROM schema_version WHERE version<=24 ORDER BY version').all(),
      prior,
    );
    assert.equal(db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 84);
    assert.ok(db.prepare('SELECT applied_at FROM schema_version WHERE version=74').pluck().get());
    assert.ok(db.prepare('SELECT applied_at FROM schema_version WHERE version=82').pluck().get());
    assert.equal(
      db.prepare('SELECT COUNT(*) FROM schema_version WHERE version IN (29,59,63,77,78,83)').pluck().get(),
      0,
    );
    assert.deepEqual(db.prepare('SELECT thread_id,inspected,outcome FROM recall_events').get(), {
      thread_id: 'old-thread',
      inspected: 1,
      outcome: 'used',
    });
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM evidence_fts WHERE evidence_fts MATCH 'legacykeyword'").pluck().get(),
      1,
    );
    assert.deepEqual(db.prepare('SELECT * FROM task_run_ledger').all(), scheduler);
    assert.deepEqual(
      db.prepare("SELECT name,sql FROM sqlite_schema WHERE tbl_name='task_run_ledger' ORDER BY name").all(),
      schedulerShape,
    );
  } finally {
    await storage.close();
  }
  const v84 = await fingerprint(path);
  const same = await openMemoryStorage(options(true));
  await same.close();
  assert.equal(await fingerprint(path), v84);

  const later = connect();
  later.exec(`ALTER TABLE memory_matters ADD COLUMN description_author_role TEXT;
    INSERT INTO schema_version VALUES (89, '2026-01-03T00:00:00.000Z')`);
  later.close();
  const v89 = await fingerprint(path);
  const forward = await openMemoryStorage(options(true));
  try {
    assert.equal(forward.db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 89);
  } finally {
    await forward.close();
  }
  assert.equal(await fingerprint(path), v89);
});

test('a failed V41 upgrade is atomic, and retry retains the historical Cue and append-only fence', async (t) => {
  const { draft, options, path, connect } = await historicalFixture(t, 41);
  draft.exec(`INSERT INTO memory_cue_events
    (event_id,idempotency_key,cue_id,opportunity_id,owner_user_id,thread_id,invocation_id,resolver_family,
     source_anchor,source_revision,axis,consumption_outcome,catalog_version,resolver_version,occurred_at,created_at)
    VALUES ('event','event-key','cue','original','owner','thread','invoke','event','event-memory:old','revision',
            'consumption','presented',1,1,10,'2026-01-02');
    CREATE TRIGGER reject_upgrade BEFORE INSERT ON schema_version WHEN NEW.version=82
    BEGIN SELECT RAISE(ABORT, 'interrupted legacy upgrade'); END;`);
  draft.exec("INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES('F001','feature','active','Prior document','2026-01-01')");
  const beforeDoc = draft.prepare("SELECT anchor,kind,status,title,updated_at FROM evidence_docs WHERE anchor='F001'").get();
  draft.close();

  const before = await fingerprint(path);
  await assert.rejects(openMemoryStorage(options(true)), /interrupted legacy upgrade/);
  assert.equal(await fingerprint(path), before);
  const retry = connect();
  assert.equal(retry.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 41);
  assert.equal(retry.prepare('SELECT cue_id FROM memory_cue_events').pluck().get(), 'cue');
  retry.exec('DROP TRIGGER reject_upgrade');
  retry.close();

  const upgraded = await openMemoryStorage(options(true));
  try {
    const db = upgraded.db;
    assert.deepEqual(db.prepare("SELECT anchor,kind,status,title,updated_at FROM evidence_docs WHERE anchor='F001'").get(), beforeDoc);
    for (const name of ['transcript_backfill_files', 'document_vector_sources', 'vector_g0_document_UPDATE', 'vector_g1_document_UPDATE']) {
      assert.equal(db.prepare('SELECT name FROM sqlite_schema WHERE name=?').pluck().get(name), name);
    }
    assert.deepEqual(
      db
        .prepare('SELECT cue_id,consumer_cat_id,read_origin,read_details_json,source_revision FROM memory_cue_events')
        .get(),
      {
        cue_id: 'cue',
        consumer_cat_id: 'legacy-unbound',
        read_origin: 'push',
        read_details_json: null,
        source_revision: 'revision',
      },
    );
    assert.throws(() => db.exec("UPDATE memory_cue_events SET cue_id='changed'"), /append-only/);
    assert.equal(db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 84);
    assert.equal(
      db.prepare('SELECT applied_at FROM schema_version WHERE version=41').pluck().get(),
      '2026-01-01T00:00:00.000Z',
    );
  } finally {
    await upgraded.close();
  }
});

test('V84 maintenance restores old visibility fences only when required', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'memory-v84-fence-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'evidence.sqlite');
  const options = {
    memoryDatabase: { canonicalPath: path, storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: directory, eventDbPath: ':memory:' },
  } as MemoryHostPorts;
  const fresh = await openMemoryStorage(options);
  const cookie = fresh.db.pragma('schema_version', { simple: true });
  await fresh.close();
  const repair = new Database(path, { nativeBinding: memorySqliteBinding() });
  repair.exec(`DROP TRIGGER entity_registry_forget_no_insert;
    INSERT INTO entity_memory_forget_tombstones(entity_id,owner_user_id,forgotten_at)
    VALUES ('gone','owner','2026-01-01');
    INSERT INTO entity_registry(entity_id,entity_type,canonical_name,provenance_json,created_at,updated_at)
    VALUES ('gone','person','Forgotten source','{}','2026-01-01','2026-01-01')`);
  repair.close();
  const maintenance = await openMemoryStorage(options);
  try {
    assert.equal(
      maintenance.db.prepare("SELECT COUNT(*) FROM entity_registry WHERE entity_id='gone'").pluck().get(),
      0,
    );
    assert.equal(maintenance.db.pragma('schema_version', { simple: true }), Number(cookie) + 2);
    assert.throws(
      () =>
        maintenance.db.exec(`INSERT INTO entity_registry
      (entity_id,entity_type,canonical_name,provenance_json,created_at,updated_at)
      VALUES ('gone','person','Forbidden','{}','2026-01-01','2026-01-01')`),
      /owner-forgotten Entity/,
    );
  } finally {
    await maintenance.close();
  }
  const repaired = await fingerprint(path);
  const healthy = await openMemoryStorage(options);
  await healthy.close();
  assert.equal(await fingerprint(path), repaired);
});
