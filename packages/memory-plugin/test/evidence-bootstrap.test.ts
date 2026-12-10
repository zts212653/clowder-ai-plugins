import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import type { MemoryHostPorts } from '../src/host-port.js';

const schedulerTables = [
  'task_run_ledger',
  'dynamic_task_defs',
  'scheduler_global_control',
  'scheduler_task_overrides',
  'scheduler_emissions',
  'pack_template_defs',
  'schedule_mutation_proposals',
  'schedule_mutation_audit',
  'task_run_stats',
];
function storageAt(canonicalPath: string, dataDir: string, allowProvision?: boolean): MemoryHostPorts {
  return {
    memoryDatabase: { canonicalPath, storageFormat: 1, allowProvision },
    memoryData: { dataDir, eventDbPath: ':memory:' },
  } as MemoryHostPorts;
}
async function fingerprint(path: string) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

test('explicit provisioning creates the complete Memory V84 layout and keeps Scheduler separate', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-provision-v84-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const canonicalPath = join(root, 'first-start', 'evidence.sqlite');
  await assert.rejects(openMemoryStorage(storageAt(canonicalPath, root)));
  await assert.rejects(access(canonicalPath), { code: 'ENOENT' });
  const storage = await openMemoryStorage(storageAt(canonicalPath, root, true));
  try {
    const db = storage.db;
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    const objects = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").pluck().all();
    assert.equal(objects.length, 203);
    assert.ok(schedulerTables.every((table) => !objects.includes(table)));
    assert.deepEqual(
      db.prepare('SELECT MIN(version), MAX(version), COUNT(*) FROM schema_version').raw().get(),
      [1, 84, 78],
    );
    assert.ok(db.prepare('SELECT applied_at FROM schema_version WHERE version=74').pluck().get());
    assert.equal(db.prepare('SELECT revision FROM memory_source_revision WHERE id=1').pluck().get(), 0);
    assert.deepEqual(db.pragma('foreign_key_check'), []);

    const matched = db.prepare('SELECT COUNT(*) FROM evidence_fts WHERE evidence_fts MATCH ?').pluck();
    await storage.runWrite(() =>
      db
        .prepare(`INSERT INTO evidence_docs
      (anchor,kind,status,title,summary,keywords,updated_at)
      VALUES ('canon','decision','active','azure','content','memory','2026-12-08')`)
        .run(),
    );
    assert.equal(matched.get('azure'), 1);
    await storage.runWrite(() => db.prepare("UPDATE evidence_docs SET title='coral' WHERE anchor='canon'").run());
    assert.equal(matched.get('azure'), 0);
    assert.equal(matched.get('coral'), 1);
    await storage.runWrite(() => db.prepare("DELETE FROM evidence_docs WHERE anchor='canon'").run());
    assert.equal(matched.get('coral'), 0);
  } finally {
    await storage.close();
  }

  const before = await fingerprint(canonicalPath);
  const reopened = await openMemoryStorage(storageAt(canonicalPath, root, true));
  await reopened.close();
  assert.equal(await fingerprint(canonicalPath), before, 'provisioning leaves an existing valid database alone');
});

test('provisioning retries an empty file and refuses to replace unrecognized evidence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-provision-fence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const partial = join(root, 'empty.sqlite');
  await writeFile(partial, '');
  const recovered = await openMemoryStorage(storageAt(partial, root, true));
  await recovered.close();

  const incompatible = join(root, 'existing.sqlite');
  const old = new Database(incompatible, { nativeBinding: memorySqliteBinding() });
  old.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version VALUES (83);
    CREATE TABLE retained (body TEXT);
    INSERT INTO retained VALUES ('keep');`);
  old.close();
  const before = await fingerprint(incompatible);
  await assert.rejects(openMemoryStorage(storageAt(incompatible, root, true)), /requires the V84 evidence layout/);
  assert.equal(await fingerprint(incompatible), before);
});
