import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginThreadHost, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import { createCurationHistory } from '../src/curation/history-source.js';

test('curation history keeps neutral paging, publication, body and author facts separate', async () => {
  const owner = 'fixture-owner';
  const summary = (id: string, createdBy = owner): PluginThreadSummary => ({
    id,
    createdBy,
    title: `  ${id}  `,
    createdAt: 1,
    lastActiveAt: 9,
    deepLinkUrl: 'https://owner.example/timeline',
    preferredCats: [],
    featureRefs: [],
  });
  const first = Array.from({ length: 50 }, (_, index) => summary(`thread-${index}`));
  const operations = { ...summary('operations', 'system'), systemManaged: true };
  const pager: unknown[] = [];
  const source: Pick<PluginThreadHost, 'list' | 'get' | 'history'> = {
    async list(options) {
      pager.push(options);
      return options?.before ? [operations, summary('foreign', 'another-owner')] : first;
    },
    async get(id) {
      return first.find((candidate) => candidate.id === id) ?? null;
    },
    async history(threadId, request) {
      assert.equal(threadId, 'thread-0');
      if (request.kind === 'resolve') return { kind: 'resolve', cursor: 'v2:0000000000000001:hidden' };
      if (request.kind === 'head') return { kind: 'head', cursor: 'v2:0000000000000002:visible', lastActivityAt: 4 };
      if (request.kind === 'inspect') {
        assert.equal(request.messageId, 'hidden');
        return { kind: 'inspect', published: true, authorCatId: 'quoted-role', message: null };
      }
      return {
        kind: 'forward',
        scanIncomplete: true,
        scanned: [
          { id: 'hidden', cursor: 'v2:0000000000000001:hidden', timestamp: 2, textLength: 17, message: null },
          {
            id: 'visible',
            cursor: 'v2:0000000000000002:visible',
            timestamp: 4,
            textLength: 12,
            message: {
              id: 'visible',
              threadId,
              timestamp: 4,
              userId: owner,
              catId: null,
              content: 'visible body',
              mentions: [],
              sourceRevision: 'fixture-revision',
              contentBlocks: [
                {
                  type: 'context_attachment',
                  attachment: {
                    kind: 'quote',
                    text: 'quote',
                    comment: 'note',
                    source: { kind: 'message', threadId, messageId: 'hidden' },
                  },
                },
              ],
            },
          },
        ],
      };
    },
  };
  const adapter = createCurationHistory(source as PluginThreadHost, owner);
  await assert.rejects(adapter.listThreads('ordinary', AbortSignal.abort()), { name: 'AbortError' });
  const listed = await adapter.listThreads('status');
  assert.deepEqual(pager, [{ limit: 50 }, { limit: 50, before: { id: 'thread-49', lastActiveAt: 9 } }]);
  assert.deepEqual(listed.at(-1), { id: 'operations', createdAt: 1, title: 'operations', systemKind: 'system' });
  assert.equal((await adapter.listThreads()).at(-1)?.id, 'thread-49');
  assert.deepEqual(await adapter.readThread({ threadId: 'thread-0' }), {
    id: 'thread-0',
    createdAt: 1,
    title: '  thread-0  ',
  });
  assert.equal(await adapter.lastActivity({ threadId: 'thread-0' }), 4);
  const coordinate = { threadId: 'thread-0', messageId: 'hidden' };
  assert.equal(await adapter.hasStatusSource(coordinate), true);
  assert.equal(await adapter.hasReadableSource(coordinate), false);
  const batch = await adapter.readBatch({ threadId: 'thread-0', after: null, limit: 50 });
  assert.deepEqual(
    batch.scannedMessages.map(({ tokenCount }) => tokenCount),
    [5, 3],
  );
  assert.equal(batch.scanIncomplete, true);
  assert.deepEqual(batch.messages[0]?.parts, [
    { heading: '[Body author user]', text: 'visible body' },
    { heading: '[Quoted text; author quoted-role; source thread-0#hidden]', text: 'quote' },
    { heading: '[Comment author user; outer message visible]', text: 'note' },
  ]);
});
