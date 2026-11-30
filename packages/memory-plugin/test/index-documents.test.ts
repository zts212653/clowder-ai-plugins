import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { fakeKv, host, manifest, seedEvidenceDatabase } from './host-fixture.js';

test('document batches belong to the admitted Memory activation and preserve historical evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-index-writer-'));
  const path = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(path);
  const nativeBinding = fileURLToPath(
    new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url),
  );
  const reader = new Database(path, { nativeBinding });
  reader.exec('CREATE TABLE thread_curation_state(thread_id TEXT, summary_revision TEXT, directory_line TEXT)');
  reader.exec("UPDATE evidence_docs SET generalizable=1,first_indexed_at=42 WHERE anchor='F042'");
  const active = await createMemoryPluginModule().create(manifest).start(host(fakeKv().port, path, root));
  try {
    const item = { anchor: 'F042', kind: 'feature', status: 'active', title: 'Atomic indexing',
      authority: 'validated', sourcePath: 'features/F042.md', sourceHash: 'revision-two',
      updatedAt: '2026-11-30T00:00:00.000Z' };
    const request = (passages: string[]) => ({
      operation: 'index.documents.commit',
      input: { documents: [{ item, passages }] },
    });
    assert.deepEqual(await active.actions['memory.dispatch'](request(['first draft', 'removed next'])), { committed: ['F042'] });
    sqliteVec.load(reader);
    for (const suffix of ['', '_g1']) {
      const table = 'passage_vectors' + suffix;
      reader.exec('CREATE VIRTUAL TABLE ' + table + ' USING vec0(passage_key TEXT PRIMARY KEY, embedding float[2])');
      const insert = reader.prepare('INSERT INTO ' + table + ' VALUES (?, ?)');
      for (const key of ['md-0', 'md-1']) insert.run(JSON.stringify([item.anchor, key]), '[1, 0]');
      insert.run(JSON.stringify(['test:legacy-fixture-v0141', 'md-0']), '[1, 0]');
    }
    assert.deepEqual(await active.actions['memory.dispatch'](request(['published passage'])), { committed: ['F042'] });
    assert.deepEqual(reader.prepare('SELECT source_hash,generalizable,first_indexed_at FROM evidence_docs WHERE anchor=?').get(item.anchor),
      { source_hash: 'revision-two', generalizable: 1, first_indexed_at: 42 });
    assert.deepEqual(reader.prepare('SELECT passage_id,content FROM evidence_passages WHERE doc_anchor=?').all(item.anchor),
      [{ passage_id: 'md-0', content: 'published passage' }]);
    assert.equal(reader.prepare("SELECT count(*) FROM evidence_docs WHERE anchor='test:legacy-fixture-v0141'").pluck().get(), 1);
    for (const suffix of ['', '_g1']) {
      const table = 'passage_vectors' + suffix;
      assert.deepEqual(reader.prepare('SELECT passage_key FROM ' + table).pluck().all(),
        [JSON.stringify(['test:legacy-fixture-v0141', 'md-0'])]);
    }
  } finally {
    await active.stop({ reason: 'test' });
    reader.close();
    await rm(root, { recursive: true, force: true });
  }
});
