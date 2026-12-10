import assert from 'node:assert/strict';
import test from 'node:test';
import { eventOutputSchemas } from '@clowder-ai/plugin-memory-contract/event';
import type { PluginMessage, PluginThreadHost, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { EventMemoryStore } from '../src/events/EventMemoryStore.js';
import { backfillOwnedEvents } from '../src/operations/event-backfill.js';
import { dispatchEvent } from '../src/operations/event.js';
import { buildBackfillEvent, detectGradedMagicWords } from '../src/operations/magic-word-backfill.js';

test('backfill keeps explicit routing attribution and only known definitions lower confidence', () => {
  const governance = '-「脚手架」= 临时方案 → 停并审视';
  const content = '「其它词」= 说明。脚手架 @opus';
  const hit = detectGradedMagicWords(content, governance, true)[0];
  assert.ok(hit);
  assert.equal(hit.confidence, 'high');
  const message = {
    id: 'source', threadId: 'thread', timestamp: 1, content, mentions: ['opus'], extra: { targetCats: ['codex'] },
  };
  assert.equal(buildBackfillEvent(message, hit).cat, 'codex');
  assert.equal(buildBackfillEvent({ ...message, extra: { targetCats: [] } }, hit).cat, 'opus');
  assert.equal(detectGradedMagicWords('「脚手架」= 临时方案 @opus', governance, true)[0]?.confidence, 'low');
});

test('owner backfill resumes short pages and preserves attribution in an owner-indexed system conversation', async (t) => {
  const store = new EventMemoryStore(':memory:', (path) => new Database(path));
  await store.initialize();
  t.after(() => store.close());
  const owner = 'owner';
  const shared = 'owner-indexed-system';
  const summary = (id: string, createdBy: string, lastActiveAt: number): PluginThreadSummary => ({
    id, createdBy, lastActiveAt, createdAt: 0, title: id, deepLinkUrl: '/thread/' + id, preferredCats: [], featureRefs: [],
  });
  const listed = [summary(shared, 'system', 12), summary('owner-thread', owner, 10), summary('foreign', 'other', 8)];
  const fixture = (id: string, threadId: string, timestamp: number, options: Partial<PluginMessage> = {}): PluginMessage => ({
    id, threadId, timestamp, userId: owner, catId: null, from: { kind: 'user', userId: owner },
    content: '脚手架 @opus', mentions: ['opus'], sourceRevision: 'fixture', ...options,
  });
  const messages = new Map([
    ['owned-shared', fixture('owned-shared', shared, 5, { extra: { targetCats: ['codex'] } })],
    ['wrong-user', fixture('wrong-user', shared, 6, { userId: 'other' })],
    ['queued', fixture('queued', shared, 7, { deliveryStatus: 'queued' })],
    ['drift', fixture('drift', 'moved-thread', 8)],
    ['local', fixture('local', 'owner-thread', 4, { catId: 'opus', from: { kind: 'agent', catId: 'opus' } })],
  ]);
  const coordinates = new Map<string, string[]>([
    [shared, ['owned-shared', 'wrong-user', 'queued', 'drift']],
    ['owner-thread', ['local']],
  ]);
  const reads: Array<{ threadId: string; before?: string }> = [];
  const threads: Pick<PluginThreadHost, 'list' | 'readMessages'> = {
    async list() { return listed; },
    async readMessages(threadId, { before }) {
      reads.push({ threadId, before: before?.id });
      const message = (coordinates.get(threadId) ?? [])
        .flatMap((id) => messages.get(id) ?? [])
        .filter((row) => !before || row.timestamp < before.timestamp)
        .at(-1);
      return message ? [{ id: message.id, timestamp: message.timestamp, content: '', sender: { kind: 'owner' } }] : [];
    },
  };
  const source = { async caller() { return { userId: owner }; }, async assertCurrent() {} };
  const ports = { threads, messaging: { async get(id: string) { return messages.get(id) ?? null; } } };
  const governance = '-「脚手架」= 临时方案 → 停并审视';
  assert.deepEqual(await backfillOwnedEvents(store, source, ports, governance), { scanned: 2, marked: 2, skipped: 0, failed: 0 });
  assert.deepEqual(reads.filter(({ threadId }) => threadId === shared).map(({ before }) => before),
    [undefined, 'drift', 'queued', 'wrong-user', 'owned-shared']);
  assert.ok(reads.every(({ threadId }) => threadId !== 'foreign'));
  assert.deepEqual(store.listEvents({ ownerUserId: owner }).map(({ threadId, messageId, cat, confidence }) =>
    ({ threadId, messageId, cat, confidence })), [
    { threadId: shared, messageId: 'owned-shared', cat: 'codex', confidence: 'high' },
    { threadId: 'owner-thread', messageId: 'local', cat: 'opus', confidence: 'low' },
  ]);
  assert.deepEqual(await backfillOwnedEvents(store, source, ports, governance), { scanned: 2, marked: 0, skipped: 2, failed: 0 });
});

test('event backfill scans owner history, excludes non-owner and system rows, and is idempotent', async (t) => {
  const store = new EventMemoryStore(':memory:', (path) => new Database(path));
  await store.initialize();
  t.after(() => store.close());
  let owner = 'owner';
  const source = {
    async caller() { return { userId: owner }; },
    async assertCurrent() {},
  };
  const governanceContent = '-「脚手架」= 临时方案 → 停并审视\n-「补锅匠」= 逐点修补 → 审计';
  const threadRows = [
    { id: 'default', createdBy: 'system', lastActiveAt: 20 },
    { id: 'owned', createdBy: 'owner', lastActiveAt: 10 },
    { id: 'foreign', createdBy: 'other', lastActiveAt: 1 },
  ];
  const allMessages = {
    default: [
      { id: 'mine', threadId: 'default', userId: 'owner', catId: null, content: '脚手架 @opus', mentions: ['opus'], timestamp: 10, from: { kind: 'user' as const } },
      { id: 'system', threadId: 'default', userId: 'system', catId: null, content: '补锅匠', mentions: [], timestamp: 11, from: { kind: 'system' as const } },
      { id: 'theirs', threadId: 'default', userId: 'other', catId: null, content: '补锅匠', mentions: [], timestamp: 12, from: { kind: 'user' as const } },
    ],
    owned: [
      { id: 'cat', threadId: 'owned', userId: 'owner', catId: 'opus', content: '补锅匠', mentions: ['opus'], timestamp: 13, from: { kind: 'agent' as const } },
    ],
    foreign: [{ id: 'hidden', threadId: 'foreign', userId: 'other', catId: null, content: '脚手架', mentions: [], timestamp: 14, from: { kind: 'user' as const } }],
  };
  const threads = {
    async list({ limit = 50, before }: { limit?: number; before?: { id: string; lastActiveAt: number } } = {}) {
      const start = before ? threadRows.findIndex((thread) => thread.id === before.id) + 1 : 0;
      return threadRows.slice(start, start + limit);
    },
    async readMessages(threadId: string, request: { before?: { timestamp: number; id: string }; limit: number }) {
      const messages = allMessages[threadId as keyof typeof allMessages] ?? [];
      return messages.filter(({ timestamp }) => !request.before || timestamp < request.before.timestamp)
        .slice(-request.limit)
        .map(({ id, timestamp, content }) => ({ id, timestamp, content, sender: { kind: 'owner' as const } }));
    },
  };
  const messaging = {
    async get(id: string): Promise<PluginMessage | null> {
      const row = Object.values(allMessages).flat().find((message) => message.id === id);
      if (!row || (row.userId !== owner && row.from.kind !== 'system')) return null;
      const from = row.catId ? { kind: 'agent' as const, catId: row.catId } :
        row.from.kind === 'system' ? { kind: 'system' as const } : { kind: 'user' as const, userId: row.userId };
      return { ...row, from, sourceRevision: 'revision' };
    },
  };
  const dispatch = (governance = governanceContent) => dispatchEvent(store, source, {
    operation: 'event.backfill', input: { governanceContent: governance },
  }, threads as never, messaging);

  const first = eventOutputSchemas['event.backfill'].parse(await dispatch());
  assert.equal(first.scanned, 2);
  assert.equal(first.marked, 2);
  assert.deepEqual(store.listEvents({ ownerUserId: 'owner' }).map(({ type, confidence }) => ({ type, confidence })), [
    { type: '补锅匠', confidence: 'low' },
    { type: '脚手架', confidence: 'high' },
  ]);
  const second = eventOutputSchemas['event.backfill'].parse(await dispatch());
  assert.equal(second.marked, 0);
  assert.equal(second.skipped, 2);
  owner = 'other';
  assert.equal(eventOutputSchemas['event.backfill'].parse(await dispatch()).marked, 2);
  assert.equal(store.listEvents({ ownerUserId: 'other' }).length, 2);
});

test('magic-word meanings are parsed from the supplied governance text', async () => {
  const store = new EventMemoryStore(':memory:', (path) => new Database(path));
  await store.initialize();
  try {
    const result = eventOutputSchemas['event.magic_word_meanings'].parse(await dispatchEvent(store, {
      async caller() { return { userId: 'owner' }; },
      async assertCurrent() {},
    }, {
      operation: 'event.magic_word_meanings',
      input: { governanceContent: '-「四象限／unknown-first」= 过早收敛 → 验证未知\n无关内容' },
    }));
    assert.deepEqual(result, { magicWords: [
      { word: '四象限', meaning: '过早收敛', action: '验证未知' },
      { word: 'unknown-first', meaning: '过早收敛', action: '验证未知' },
    ] });
  } finally {
    store.close();
  }
});

test('the private Event store grants navigation only for the authenticated owner and a usable brake', async (t) => {
  const store = new EventMemoryStore(':memory:', (path) => new Database(path));
  await store.initialize();
  t.after(() => store.close());
  let owner = 'owner';
  const base = { type: 'brake', trigger: 'human_brake', cat: 'member', threadId: 'thread', messageId: 'message',
    timestamp: 100, summary: 'fixture', cognitiveTransition: null, relatedHarness: null, confidence: 'high' } as const;
  const usable = store.markEvent(base, owner).event!;
  const weak = store.markEvent({ ...base, messageId: 'weak', confidence: 'low' }, owner).event!;
  let canNavigate = true;
  const navigation: unknown[] = [];
  const read = async (eventId: string) => eventOutputSchemas['event.brake_source'].parse(await dispatchEvent(store, {
    async caller() { return { userId: owner }; },
    async assertCurrent() {},
  }, { operation: 'event.brake_source', input: { eventId } }, {
    async list() { return []; },
    async readMessages() { return []; },
    async history(threadId, query) {
      navigation.push([threadId, query]);
      assert.equal(query.kind, 'navigation');
      return { kind: 'navigation', target: canNavigate ? { threadId, messageId: query.messageId, title: 'Owned thread' } : null };
    },
  }));
  const unavailable = { title: null, canOpen: false };
  assert.deepEqual(await read(weak.eventId), unavailable);
  owner = 'other';
  assert.deepEqual(await read(usable.eventId), unavailable);
  assert.deepEqual(navigation, []);
  owner = 'owner';
  assert.deepEqual(await read(usable.eventId), { threadId: 'thread', messageId: 'message', title: 'Owned thread', canOpen: true });
  assert.deepEqual(navigation, [['thread', { kind: 'navigation', messageId: 'message' }]]);
  canNavigate = false;
  assert.deepEqual(await read(usable.eventId), unavailable);
});
