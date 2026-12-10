import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectDocumentIndex } from '../dist/indexer/ProjectDocumentIndex.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import type { MemoryHostPorts } from '../src/host-port.js';

test('published Taste projection reads private rebuild state and the durable checkpoint', async (t) => {
  const base = join(import.meta.dirname, '..', '.tmp-verify', 'taste-owned-proposal-fixtures');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'projection-'));
  const publishedRoot = join(root, 'project');
  const docsRoot = join(publishedRoot, 'docs');
  await mkdir(join(docsRoot, 'features'), { recursive: true });
  await writeFile(join(docsRoot, 'features', 'F221-fixture.md'), '# F221 Taste projection\n\nA committed document.\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: publishedRoot, windowsHide: true });
  git('init', '--quiet', '--initial-branch=main');
  git('add', 'docs');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Fixture');
  const projectIndex = { publishedRoot, docsRoot, ownerUserId: 'owner' };
  const ports = {
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex },
  } as MemoryHostPorts;
  const storage = await openMemoryStorage(ports, join(root, 'installation'));
  const documents = new ProjectDocumentIndex(storage, projectIndex);
  t.after(async () => {
    await documents.close();
    await storage.close();
  });
  assert.deepEqual(documents.getPublishedStatus(), { state: 'pending' });
  const rebuilding = documents.rebuild();
  assert.equal(documents.getPublishedStatus()?.state, 'pending');
  await rebuilding;
  const status = documents.getPublishedStatus();
  assert.equal(status?.state, 'up_to_date');
  assert.equal(status.publicationRef, 'HEAD');
  assert.equal(status.observedVersion, status.indexedVersion);
  assert.ok(status.lastSuccessAt);
  assert.equal(status.pendingPaths, 0);
  storage.db.prepare('INSERT INTO embedding_meta (key, value) VALUES (?, ?)')
    .run('published_document_refresh_failure_v1', publishedRoot);
  const degraded = documents.getPublishedStatus();
  assert.equal(degraded?.state, 'degraded');
  assert.equal(degraded.error, 'source_update_failed');
  assert.equal(degraded.indexedVersion, status.indexedVersion);
  await documents.rebuild();
  assert.equal(documents.getPublishedStatus()?.state, 'up_to_date');
});
