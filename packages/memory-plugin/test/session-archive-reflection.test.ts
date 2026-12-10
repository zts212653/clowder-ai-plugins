import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginSessionArchive, PluginSessionArchivePage } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import { createSessionArchiveReflection } from '../src/reflection/session-archive-reflection.js';

test('archived reflection ingests a verified seal and recovers the prior home day without emitting incomplete archives', async (t) => {
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  const now = Date.parse('2026-12-10T01:00:00+08:00');
  const yesterday = now - 3_600_000 * 4;
  const ownerUserId = 'owner';
  const threadId = 'thread';
  const catId = 'codex';
  const session = (sessionId: string, scope: PluginSessionArchive['scope'] = 'home'): PluginSessionArchive => ({
    sessionId, threadId, catId, revision: 'fixture-revision', createdAt: yesterday - 1000, updatedAt: now,
    scope, status: sessionId === 'sealed' ? 'sealed' : 'active',
  });
  const archives = [session('sealed'), session('prior-home'), session('changed'), session('scoped', 'scoped'), session('watcher', 'watcher')];
  const event = (content: string, eventNo: number, at = yesterday) => ({
    kind: 'text' as const, content, eventNo, t: at, invocationId: 'turn',
  });
  const storage = {
    db, async runWrite<T>(work: () => T | Promise<T>) { return work(); },
  };
  const read: string[] = [];
  const runtime = createSessionArchiveReflection(storage, {
    async list() {
      return [{ id: threadId, title: 'fixture', deepLinkUrl: '/', lastActiveAt: now,
        createdAt: yesterday, preferredCats: [], featureRefs: [] }];
    },
    async listSessionArchives(input) {
      assert.deepEqual(input, { threadId, limit: 50 });
      return archives;
    },
    async readSessionArchive({ sessionId, revision, cursor }): Promise<PluginSessionArchivePage> {
      assert.equal(revision, 'fixture-revision');
      read.push(sessionId);
      switch (sessionId) {
        case 'sealed':
          return cursor ? { status: 'ready', events: [event('我很想试试新的索引方案', 4)] }
            : { status: 'ready', events: [event('我们决定保持现有的路径', 2)], next: { eventNo: 4 } };
        case 'prior-home':
          return { status: 'ready', events: [
            event('我们采用缓存策略减少读取', 7),
            event('我们决定今天采用另一条路径', 9, now),
          ] };
        case 'changed':
          return cursor ? { status: 'changed' }
            : { status: 'ready', events: [event('我一直惦记半页上的内容', 7)], next: { eventNo: 8 } };
        default:
          return assert.fail('non-home archive reached daily ingestion');
      }
    },
  }, ownerUserId, () => now);
  assert.ok(runtime);
  const payload = { ownerUserId, threadId, catId, sessionId: 'sealed', sealReason: 'rotation', timeZone: 'Asia/Shanghai' };
  const authority = {
    userId: ownerUserId, threadId, catId, invocationId: 'sealed', async assertCurrent() {},
  };
  assert.equal(await runtime.onSessionSealed(payload, { ...authority, invocationId: 'foreign' }), undefined);
  assert.deepEqual(read, []);
  const initial = await runtime.onSessionSealed(payload, authority);
  assert.equal(initial?.accepted.length, 2);
  assert.deepEqual(read, ['sealed', 'sealed']);

  const result = await runtime.runDaily('Asia/Shanghai', new AbortController().signal);
  assert.deepEqual(result, { sourceLocalDate: '2026-12-09', sessionsConsidered: 3, accepted: 1, duplicates: 2, rejected: 0 });
  const records = db.prepare('SELECT normalized_claim, destination, source_ref_json FROM reflection_outputs ORDER BY normalized_claim')
    .all() as Array<{ normalized_claim: string; destination: string; source_ref_json: string }>;
  assert.deepEqual(new Set(records.map((row) => row.normalized_claim)),
    new Set(['我很想试试新的索引方案', '我们决定保持现有的路径', '我们采用缓存策略减少读取']));
  const desire = records.find((row) => row.destination === 'f255_private_cue');
  assert.ok(desire);
  assert.equal(JSON.parse(desire.source_ref_json).eventNo, 4);
  assert.equal(db.prepare("SELECT COUNT(*) FROM reflection_outputs WHERE projection_state='pending' AND destination='f255_private_cue'").pluck().get(), 1);
});
