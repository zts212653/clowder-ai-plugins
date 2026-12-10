import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initializeShadowVectorGeneration } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import { captureVectorSource } from '@clowder-ai/plugin-memory-contract/vector-source';
import { commitIndexVectors } from '@clowder-ai/plugin-memory-contract/vector-writes';
import { ProjectDocumentIndex } from '../dist/indexer/ProjectDocumentIndex.js';
import { loadMemoryVectorExtension, openMemoryStorage } from '../dist/open-memory-storage.js';
import type { MemoryHostPorts } from '../src/host-port.js';

for (const fixture of [
  { scanner: 'docs-root', source: 'docs/features/old-guide.md', stored: 'features/old-guide.md' },
  { scanner: 'project-root', source: 'docs/old-guide.md', stored: 'docs/old-guide.md' },
]) {
  test(
    'reindex retires its removed source and reports pre-change graph dependents for ' + fixture.scanner,
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'project-reindex-'));
      const repo = join(root, 'repo');
      const docsRoot = join(repo, 'docs');
      const install = join(root, 'private');
      const origin = join(repo, fixture.source);
      await mkdir(fixture.scanner === 'docs-root' ? join(docsRoot, 'features') : docsRoot, { recursive: true });
      if (fixture.scanner === 'project-root') await writeFile(join(repo, 'package.json'), '{"name":"reindex-fixture"}');
      await writeFile(origin, '# Legacy guide\n\nThe retired source was indexed from this original body.\n');

      const config = { docsRoot, ownerUserId: 'fixture-owner' };
      const storage = await openMemoryStorage(
        {
          memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
          memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: config },
        } as MemoryHostPorts,
        install,
      );
      const index = new ProjectDocumentIndex(storage, config);
      t.after(async () => {
        await index.close();
        await storage.close();
        await rm(root, { recursive: true, force: true });
      });

      await index.rebuild();
      const { db } = storage;
      const byPath = db
        .prepare<[string], string>("SELECT anchor FROM evidence_docs WHERE replace(source_path,char(92),'/')=?")
        .pluck();
      const oldAnchor = byPath.get(fixture.stored);
      assert.ok(oldAnchor);
      const passages = db
        .prepare<[string], string>('SELECT passage_id FROM evidence_passages WHERE doc_anchor=?')
        .pluck();
      const firstPassage = passages.all(oldAnchor)[0];
      assert.ok(firstPassage);
      assert.equal(loadMemoryVectorExtension(db), true);
      const model = { modelId: 'fixture-encoder', modelRev: '1', dim: 2 };
      initializeShadowVectorGeneration(db, model);
      const passageKey = JSON.stringify([oldAnchor, firstPassage]);
      const vectors = (
        [
          [oldAnchor, 'documents'],
          [passageKey, 'passages'],
        ] as const
      ).map(([key, kind]) => {
        const before = captureVectorSource(db, kind, key);
        assert.ok(before);
        const { text: _text, ...stamp } = before;
        return { ...stamp, vector: [1, 0] };
      });
      assert.deepEqual(commitIndexVectors(db, { model, vectors }), [true, true]);

      const createDependent = db.prepare(
        "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES (?,'lesson','active',?,'2026-12-10')",
      );
      for (const id of ['related-note', 'evolution-note', 'unrelated-note']) createDependent.run(id, id);
      const edge = db.prepare("INSERT INTO edges(from_anchor,to_anchor,relation,provenance) VALUES (?,?,?,'manual')");
      edge.run('related-note', oldAnchor, 'related');
      edge.run('related-note', oldAnchor, 'evolved_from');
      edge.run('evolution-note', oldAnchor, 'evolved_from');
      edge.run('unrelated-note', oldAnchor, 'supersedes');

      await unlink(origin);
      const paths = [fixture.source.replaceAll('/', '\\')];
      const result = await index.reindex(paths, async () => {});
      assert.ok('invalidated' in result);
      assert.deepEqual([...result.invalidated].sort(), ['evolution-note', 'related-note']);
      assert.equal(byPath.get(fixture.stored), undefined);
      assert.deepEqual(passages.all(oldAnchor), []);
      assert.equal(db.prepare('SELECT 1 FROM evidence_vectors WHERE anchor=?').get(oldAnchor), undefined);
      assert.equal(db.prepare('SELECT 1 FROM passage_vectors WHERE passage_key=?').get(passageKey), undefined);
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) FROM evidence_docs WHERE anchor IN ('related-note','evolution-note','unrelated-note')",
          )
          .pluck()
          .get(),
        3,
      );

      const repeated = await index.reindex(paths, async () => {});
      assert.ok('invalidated' in repeated);
      assert.deepEqual(repeated.invalidated, []);
    },
  );
}
