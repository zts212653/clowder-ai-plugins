import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { messageSearchResponseSchema } from '@clowder-ai/plugin-memory-contract/search';
import type { PluginActionContext, PluginThreadHost, PluginTimelineMessage } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { dispatchMessageSearch } from '../src/message-search/dispatch.js';
import { dispatchMessageNavigationSource } from '../src/message-search/navigation-source.js';
import { createTimelineNavigationSource } from '../src/message-search/timeline-navigation-source.js';
import { createOwnedMessageSearchSource } from '../src/message-search/owned-message-search-source.js';
import { projectPublishedContent } from '../src/message-search/published-content-revision.js';

const owner = 'owner';
const caller: PluginActionContext = {
  userId: owner,
  catId: 'user',
  threadId: 'owned',
  invocationId: 'turn',
  originTriggerMessageId: 'trigger',
  async assertCurrent() {},
};
const baseTime = Date.parse('2026-12-08T01:02:03Z');
const summary = (id: string, lastActiveAt: number) => ({
  id,
  title: id,
  createdBy: owner,
  createdAt: 0,
  lastActiveAt,
  deepLinkUrl: '/threads/' + id,
  preferredCats: [],
  featureRefs: [],
});
const message = (threadId: string, messageId: string, timestamp = baseTime): PluginTimelineMessage => ({
  threadId,
  messageId,
  timestamp,
  timelineOrderAt: timestamp + 1,
  content: 'Found important keyword.',
  attribution: { speaker: 'connector', speakerLabel: 'Project' },
  publiclyQuotable: true,
});

test('private message search uses paged, owner-scoped live timeline facts and exact final fences', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const tail = message('shared', 'two', baseTime + 300);
  const first = message('owned', 'one');
  const hidden = message('owned', 'hidden');
  const unrelated = message('private', 'foreign');
  const trigger = message('owned', 'trigger');
  const edited = message('owned', 'edited');
  const old = message('owned', 'suppressed');
  const rows = [first, tail, hidden, unrelated, trigger, edited, old];
  for (const id of new Set(rows.map(({ threadId }) => threadId)))
    db.prepare("INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES (?,'thread','active',?,?)").run(
      'thread-' + id,
      id,
      new Date(baseTime).toISOString(),
    );
  for (const row of rows)
    db.prepare(
      'INSERT INTO evidence_passages(doc_anchor,passage_id,content,speaker,created_at) VALUES (?,?,?,?,?)',
    ).run(
      'thread-' + row.threadId,
      'msg-' + row.messageId,
      projectPublishedContent(row).content,
      row.attribution.speaker,
      new Date(row.timestamp).toISOString(),
    );
  db.prepare(
    "INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES (?,?,'fixture','committed','2026-12-08')",
  ).run('thread-owned', 'msg-suppressed');
  db.exec("INSERT INTO passage_fts(passage_fts) VALUES ('rebuild')");

  const requested: string[] = [];
  let directoryReads = 0;
  let finalReads = 0;
  let revoke = false;
  const live = new Map(rows.map((row) => [row.messageId, row]));
  const threads: Pick<PluginThreadHost, 'list' | 'history' | 'scopedTimeline'> = {
    scopedTimeline: true,
    async list(options) {
      directoryReads++;
      if (options?.before) {
        assert.deepEqual(options.before, { id: 'empty-49', lastActiveAt: 1 });
        return [summary('shared', 0)];
      }
      return [summary('owned', 50), ...Array.from({ length: 49 }, (_, i) => summary('empty-' + (i + 1), 49 - i))];
    },
    async history(threadId, request) {
      assert.equal(request.kind, 'timeline');
      if (request.kind !== 'timeline' || threadId === 'private') return { kind: 'timeline', access: 'forbidden' };
      const ids = request.selection?.kind === 'exact' ? request.selection.messageIds : [];
      requested.push(...ids);
      if (threadId === 'owned') finalReads++;
      return {
        kind: 'timeline',
        access: 'allowed',
        threadTitle: 'Hidden title',
        messages: ids.map((id) => {
          const row = live.get(id);
          if (id === 'hidden') return null;
          if (id === 'edited' || (id === 'one' && revoke && finalReads > 1))
            return row ? { ...row, content: 'Live contents changed.' } : null;
          return row ?? null;
        }),
      };
    },
  };
  const create = createOwnedMessageSearchSource(threads, owner);
  assert.ok(create);
  const operation = {
    operation: 'search.messages',
    input: { query: 'keyword', sort: 'time', mode: 'lexical', limit: 2 },
  };
  const results = messageSearchResponseSchema.parse(
    await dispatchMessageSearch(db, create(caller), undefined, operation),
  );
  assert.equal(directoryReads, 2);
  assert.deepEqual(
    results.results.map(({ messageId }) => messageId),
    ['one', 'two'],
  );
  assert.equal(results.results[0]?.threadTitle, '原对话 (owned)');
  assert.equal(results.results[0]?.timelineOrderAt, baseTime + 1);
  assert.deepEqual(results.results[0]?.matchEvidence, {
    kind: 'literal',
    terms: ['keyword'],
  });
  assert.equal(results.results[0]?.readRef?.expectedRevision, projectPublishedContent(first).revision);
  assert.ok(results.meta.partial);
  assert.ok(!requested.some((id) => ['foreign', 'trigger', 'suppressed'].includes(id)));
  assert.throws(() => create(undefined), /message_search_access_denied/);
  await assert.rejects(
    dispatchMessageSearch(db, create(caller), undefined, {
      ...operation,
      input: { ...operation.input, threadId: 'private' },
    }),
    /message_search_access_denied/,
  );

  revoke = true;
  finalReads = 0;
  const revalidated = await dispatchMessageSearch(db, create(caller), undefined, operation);
  assert.deepEqual(
    revalidated.results.map(({ messageId }) => messageId),
    ['two'],
  );
  const abort = new AbortController();
  abort.abort(new Error('caller revoked'));
  await assert.rejects(dispatchMessageSearch(db, create(caller), undefined, operation, abort.signal), /caller revoked/);
});

test('click-time navigation binds live source bytes, labels edits and blocks prepared recall', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  db.prepare(
    "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES ('thread-owned','thread','active','Owner','2026-12-08')",
  ).run();
  let live = message('owned', 'original');
  let allowed = true;
  let visible = true;
  db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,speaker,created_at) VALUES ('thread-owned','msg-original',?,'user','2026-12-08')",
  ).run(projectPublishedContent(live).content);
  const source = createTimelineNavigationSource({
    scopedTimeline: true,
    async history(threadId, request) {
      assert.equal(threadId, 'owned');
      assert.equal(request.kind, 'timeline');
      if (!allowed) return { kind: 'timeline', access: 'forbidden' };
      const messages =
        request.kind === 'timeline' && request.selection?.kind === 'exact' ? [visible ? live : null] : [];
      return {
        kind: 'timeline',
        access: 'allowed',
        threadTitle: 'Owner',
        messages,
      };
    },
  });
  assert.ok(source);
  const read = (input: { messageId?: string; contentRevision?: string }) =>
    dispatchMessageNavigationSource(db, source, async () => {}, {
      operation: 'search.navigation_source',
      input: { threadId: 'owned', ...input },
    });
  const target = { messageId: 'original' };
  const contentRevision = projectPublishedContent(live).revision;
  assert.deepEqual(await read(target), {
    status: 'available',
    target: { threadId: 'owned', ...target, contentRevision },
    updated: false,
  });
  visible = false;
  assert.deepEqual(await read(target), { status: 'missing' });
  visible = true;
  live = { ...live, content: 'Edited original source' };
  assert.deepEqual(await read({ ...target, contentRevision }), {
    status: 'missing',
  });
  db.prepare("UPDATE evidence_passages SET content=? WHERE passage_id='msg-original'").run(
    projectPublishedContent(live).content,
  );
  assert.deepEqual(await read({ ...target, contentRevision }), {
    status: 'available',
    target: {
      threadId: 'owned',
      ...target,
      contentRevision: projectPublishedContent(live).revision,
    },
    updated: true,
  });
  db.prepare(
    "INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES ('thread-owned','msg-original','lease','prepared','2026-12-08')",
  ).run();
  assert.deepEqual(await read(target), { status: 'missing' });
  assert.deepEqual(await read({}), {
    status: 'available',
    target: { threadId: 'owned' },
    updated: false,
  });
  allowed = false;
  assert.deepEqual(await read(target), { status: 'forbidden' });
});
