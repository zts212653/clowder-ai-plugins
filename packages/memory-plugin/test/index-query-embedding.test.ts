import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createOwnedIndexQueryEmbedding } from '../src/operations/vectors.js';

test('query embeddings use ready G1, retained G0 during a rebuild, or lexical search', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  db.exec(`
    INSERT INTO embedding_meta VALUES
      ('embedding_model_id','legacy'), ('embedding_model_rev','r0'), ('embedding_dim','2');
    CREATE TABLE embedding_meta_g1 (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO embedding_meta_g1 VALUES
      ('embedding_model_id','modern'), ('embedding_model_rev','r1'), ('embedding_dim','2'),
      ('embedding_representation_fingerprint','recipe-g1');
    INSERT INTO vector_generations(id,fingerprint,state) VALUES('g1','recipe-g1','building');
  `);
  const legacy = {
    model: { modelId: 'legacy', modelRev: 'r0', dim: 2, generationId: 'g0' },
    vector: [1, 0],
  };
  const modern = {
    model: { modelId: 'modern', modelRev: 'r1', dim: 2, generationId: 'g1', representationFingerprint: 'recipe-g1' },
    vector: [0, 1],
  };
  const calls: Array<{ modelId: string; dim: number } | undefined> = [];
  const source = createOwnedIndexQueryEmbedding(db, {
    async embedQuery(_query, retained) {
      calls.push(retained);
      return retained ? legacy : modern;
    },
  });

  assert.equal(await source.embedQuery('fixture'), legacy);
  assert.deepEqual(calls.splice(0), [undefined, { modelId: 'legacy', dim: 2 }]);
  db.exec("INSERT INTO embedding_meta VALUES ('vector_invalidation_quarantined','1')");
  assert.equal(await source.embedQuery('fixture'), null);
  assert.deepEqual(calls.splice(0), [undefined]);

  db.exec("UPDATE vector_generations SET state='ready' WHERE id='g1'");
  assert.equal(await source.embedQuery('fixture'), modern);
  assert.deepEqual(calls.splice(0), [undefined]);

  db.exec("INSERT INTO embedding_meta_g1 VALUES ('vector_invalidation_quarantined','1')");
  assert.equal(await source.embedQuery('fixture'), null);
  assert.deepEqual(calls.splice(0), [undefined]);

  db.exec("DELETE FROM embedding_meta WHERE key='vector_invalidation_quarantined'");
  assert.equal(await source.embedQuery('fixture'), legacy);
  assert.deepEqual(calls, [undefined, { modelId: 'legacy', dim: 2 }]);
});
