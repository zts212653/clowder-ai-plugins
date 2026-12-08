import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { CurationSourcePort } from '@clowder-ai/plugin-memory-contract/curation';
import type { VectorWriteModel } from '@clowder-ai/plugin-memory-contract/maintenance';
import { vectorGenerationTables } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import { maintainIndexVectors } from '@clowder-ai/plugin-memory-contract/vector-writes';
import Database from 'better-sqlite3';
import { loadMemoryVectorExtension, memorySqliteBinding } from '../dist/open-memory-storage.js';
import { reEmbedCurationDocument } from '../src/curation/document-embedding.js';
import { EVIDENCE_SCHEMA_V84 } from '../src/evidence-schema-v84.js';

const anchor = 'thread-stable-proof';
const text = 'Thread title Fresh overview';
const model = { modelId: 'fixture-encoder', modelRev: '1', dim: 2, generationId: 'g0' } satisfies VectorWriteModel;
const tables = vectorGenerationTables('g0');
const invalidated = { vectors: 0, proof: [{ anchor, source_hash: '', revision_hash: 'invalidated' }] };

function fixture(t: TestContext) {
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  assert.equal(loadMemoryVectorExtension(db), true);
  maintainIndexVectors(db, { kind: 'initialize-active', model });
  db.prepare(`INSERT INTO evidence_docs (anchor,kind,status,title,summary,source_hash,updated_at)
    VALUES (?, 'thread', 'active', 'Thread title', 'Fresh overview', 'old-source-hash', ?)`).run(anchor, '2026-12-09');
  const settings = { currentBinding: 'binding-one', duringEncode: () => {}, beforeQueuedWrite: () => {} };
  const calls: string[] = [];
  let writing = false;
  const runWrite = async <T>(work: () => T | Promise<T>) => {
    calls.push('writer');
    settings.beforeQueuedWrite();
    writing = true;
    try {
      return await work();
    } finally {
      writing = false;
    }
  };
  const source: Pick<CurationSourcePort, 'encodeCurationDocument' | 'isCurationEmbeddingCurrent'> = {
    async encodeCurationDocument(input) {
      assert.equal(writing, false);
      assert.deepEqual(input, { anchor, text });
      calls.push('native-encoder');
      const bindingId = settings.currentBinding;
      settings.duringEncode();
      return { bindingId, model, vector: [1, 0] };
    },
    async isCurationEmbeddingCurrent(input) {
      assert.equal(writing, true);
      assert.equal(input.anchor, anchor);
      calls.push('native-fence');
      return input.bindingId === settings.currentBinding;
    },
  };
  return {
    db,
    settings,
    calls,
    reembed: (requested = text, signal?: AbortSignal) =>
      reEmbedCurationDocument({ db, runWrite }, source, { anchor, text: requested }, signal),
    rows: () => ({
      vectors: db
        .prepare<[], number>('SELECT COUNT(*) FROM ' + tables.documents)
        .pluck()
        .get(),
      proof: db
        .prepare<[], { anchor: string; source_hash: string; revision_hash: string }>(
          'SELECT anchor, source_hash, revision_hash FROM ' + tables.documentSources + ' ORDER BY anchor',
        )
        .all(),
    }),
  };
}

test('curation commits one canonical vector and its source proof inside the Worker writer', async (t) => {
  const f = fixture(t);
  assert.equal(await f.reembed(), true);
  assert.deepEqual(f.calls, ['native-encoder', 'writer', 'native-fence']);
  const { vectors, proof } = f.rows();
  assert.equal(vectors, 1);
  assert.equal(proof.length, 1);
  assert.equal(proof[0]?.anchor, anchor);
  assert.equal(proof[0]?.source_hash, 'old-source-hash');
  assert.match(proof[0]?.revision_hash ?? '', /^[a-f0-9]{64}$/);
  assert.equal(await f.reembed(), true);
  assert.deepEqual(f.rows(), { vectors, proof });
});

test('a superseded Curation encoding binding cannot write even if SQLite model metadata still matches', async (t) => {
  const f = fixture(t);
  f.settings.beforeQueuedWrite = () => {
    f.settings.currentBinding = 'binding-two';
  };
  assert.equal(await f.reembed(), false);
  assert.deepEqual(f.calls, ['native-encoder', 'writer', 'native-fence']);
  assert.deepEqual(f.rows(), invalidated);
});

test('Curation discards vector output when the canonical document changes during encoding', async (t) => {
  const f = fixture(t);
  f.settings.duringEncode = () => {
    f.db.prepare('UPDATE evidence_docs SET summary = ? WHERE anchor = ?').run('Newer overview', anchor);
  };
  assert.equal(await f.reembed(), false);
  assert.deepEqual(f.rows(), invalidated);
});

test('a mismatched summary or a revoked Curation occurrence writes no vector', async (t) => {
  const f = fixture(t);
  assert.equal(await f.reembed('Noncanonical summary text'), false);
  assert.deepEqual(f.calls, []);
  const abort = new AbortController();
  f.settings.beforeQueuedWrite = () => abort.abort(new Error('Scheduled grant ended'));
  await assert.rejects(f.reembed(text, abort.signal), /Scheduled grant ended/);
  assert.deepEqual(f.calls, ['native-encoder', 'writer']);
  assert.deepEqual(f.rows(), invalidated);
});
