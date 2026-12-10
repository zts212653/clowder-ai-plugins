import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import Database from 'better-sqlite3';

import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import { createTasteObservatory } from '../dist/taste-observatory-runtime.js';

test('Taste Observatory file-backed observations recheck ownership, preserve current files, and shut down', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-observatory-'));
  const file = join(root, 'evidence.sqlite');
  const path = 'docs/taste/vignettes/file-read.md';
  const vignette = join(root, path);
  const anchor = 'doc:taste/vignettes/file-read';
  const db = new Database(file, { nativeBinding: memorySqliteBinding() });
  db.exec(`
    CREATE TABLE recall_events (recall_id TEXT, invocation_id TEXT, thread_id TEXT,
      candidates_json TEXT, consumed_json TEXT, timestamp INTEGER, source TEXT);
    CREATE TABLE memory_cue_events (owner_user_id TEXT, resolver_family TEXT, source_anchor TEXT);
    CREATE TABLE taste_memory_lifecycle (owner_user_id TEXT, source_path TEXT, memory_id TEXT, status TEXT, projected_revision TEXT, last_request_id TEXT);
  `);
  db.prepare("INSERT INTO recall_events VALUES (?,?,?,?,?,?,'pull')")
    .run('recall', 'inv-owner', 'thread-owner', JSON.stringify([{ anchor }, { anchor }]), JSON.stringify([{ anchor }]), 100);
  db.prepare("INSERT INTO recall_events VALUES (?,?,?,?,?,?,'pull')")
    .run('unknown', 'inv-missing', 'thread-unknown', JSON.stringify([{ anchor }]), '[]', 150);
  db.prepare("INSERT INTO recall_events VALUES (?,?,?,?,?,?,'pull')")
    .run('foreign', 'inv-shared', 'thread-owner', JSON.stringify([{ anchor }]), '[]', 200);
  mkdirSync(dirname(vignette), { recursive: true });
  writeFileSync(vignette, '---\nwhen: 2026-11-11\nquotes: ["approved"]\nscene: "test"\ntags: ["test"]\nprivacy: public\ncatId: codex\nproposalId: approved\n---\n');
  let identity = 'owner';
  let accepted = true;
  const runtime = createTasteObservatory(db, { canonicalRoot: () => root, approvalLockKey: () => 'test' }, 'owner', {
    async caller() {
      return { userId: identity, viewer: { type: 'user' }, threadId: 'thread-owner', invocationId: 'test', privateOwnerAccess: true };
    },
    async assertCurrent() {},
    async resolveRecallInvocation({ invocationId }) {
      if (invocationId === 'inv-owner') return accepted ? { kind: 'owned', threadId: 'thread-owner' } : { kind: 'foreign' };
      if (invocationId === 'inv-shared') return { kind: 'foreign' };
      return { kind: 'unverified' };
    },
    async isRecallThreadOwned({ threadId }) { return threadId === 'thread-owner' || threadId === 'thread-unknown'; },
  });
  t.after(async () => {
    await runtime.close();
    db.close();
    rmSync(vignette);
    rmSync(file);
    rmdirSync(dirname(vignette));
    rmdirSync(join(root, 'docs', 'taste'));
    rmdirSync(join(root, 'docs'));
    rmdirSync(root);
  });
  const request = { operation: 'taste.observatory', input: { includeDimensionHints: true } };
  identity = 'other';
  assert.deepEqual(await runtime.dispatch(request), { status: 401, error: 'Owner authentication required' });
  identity = 'owner';
  const terminate = t.mock.method(Worker.prototype, 'terminate');
  const reads = await Promise.all([runtime.dispatch(request), runtime.dispatch(request)]);
  assert.equal(terminate.mock.callCount(), 0);
  for (const snapshot of reads) {
    assert.ok('entries' in snapshot, JSON.stringify(snapshot));
    assert.deepEqual(snapshot.entries[0]?.search, {
      hits: 1, opened: 1, unverified: 1, latest: { threadId: 'thread-owner', recalledAt: 100, opened: true },
    });
    assert.equal(snapshot.coverage.totalUnverified, 1);
  }
  accepted = false;
  const after = await runtime.dispatch(request);
  assert.ok('entries' in after);
  assert.equal(after.entries[0]?.search?.hits, 0);
  assert.equal(after.entries[0]?.search?.unverified, 1);
  db.prepare("INSERT INTO taste_memory_lifecycle VALUES (?, ?, ?, ?, NULL, NULL)").run("owner", path, "memory-id", "forgotten");
  const withdrawn = await runtime.dispatch(request);
  assert.ok("entries" in withdrawn);
  assert.deepEqual(withdrawn.entries, []);
});
