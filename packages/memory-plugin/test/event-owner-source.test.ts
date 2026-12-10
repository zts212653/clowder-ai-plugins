import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginMessage, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import { createEventOwnerSource } from '../src/operations/event-owner-source.js';

test('browser Event provenance projects queued owner input without exposing its body', async () => {
  let viewer: { type: 'user' } | { type: 'cat'; catId: string } = { type: 'user' };
  let allowed = true;
  let current = true;
  let reads = 0;
  const thread: PluginThreadSummary = {
    id: 'thread-event', createdBy: 'owner', title: 'Event source', deepLinkUrl: '/thread/thread-event',
    createdAt: 1, lastActiveAt: 2, preferredCats: [], featureRefs: [],
  };
  let message: PluginMessage = {
    id: 'message-event', threadId: 'thread-event', userId: 'owner', catId: null, from: { kind: 'user', userId: 'owner' },
    sourceRevision: 'fixture-1', deliveryStatus: 'queued', mentions: [], timestamp: 2, content: 'Private body',
  };
  const source = createEventOwnerSource({
    async caller() { return { userId: 'owner', threadId: 'default', invocationId: 'request', viewer }; },
    async canReadThread() { return allowed; },
    async assertCurrent() { if (!current) throw new Error('revoked'); },
  }, {
    threads: { async get() { return thread; } },
    messaging: { async get() { reads += 1; return message; } },
  });
  const request = { eventId: 'evt', threadId: thread.id, messageId: message.id };
  assert.deepEqual(await source.readSource(request), {
    status: 'ready',
    sources: [{
      threadId: thread.id, messageId: message.id, speaker: '你', occurredAt: 2, canOpen: true, label: 'Event source',
    }],
  });
  viewer = { type: 'cat', catId: 'codex' };
  assert.deepEqual(await source.readSource(request), { status: 'unavailable', sources: [] });
  viewer = { type: 'user' };
  allowed = false;
  assert.deepEqual(await source.readSource(request), { status: 'unavailable', sources: [] });
  assert.equal(reads, 1);
  allowed = true;
  message = { ...message, userId: 'other-owner' };
  assert.deepEqual(await source.readSource(request), { status: 'unavailable', sources: [] });
  message = { ...message, userId: 'owner' };
  current = false;
  await assert.rejects(source.readSource(request), /revoked/);
});
