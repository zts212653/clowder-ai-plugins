import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import {
  type SearchAnswerPublicationDispatch,
  searchAnswerPublicationResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type { PluginActionContext, PluginPublishedMessage, PluginRichAttachment } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import type { AnswerPublicationMessaging } from '../src/message-search/answer-publication-messaging.js';
import { projectPublishedContent } from '../src/message-search/published-content-revision.js';
import { dispatchSearchAnswerPublication } from '../src/operations/search-answer-publication.js';

const owner = 'owner';
const threadId = 'original';
const turnId = 'turn';
const catId = 'clerk';
type Command = SearchAnswerPublicationDispatch['input'];
type Stored = PluginPublishedMessage & { publication: PluginPublishedMessage['publication'] };

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const messages = new Map<string, Stored>();
  const witness = {
    selections: 0,
    lostAck: false,
    eligible: true,
    finish: 0,
    afterSelection: undefined as (() => void) | undefined,
  };
  const add = (
    id: string,
    thread: string,
    content: string,
    options: {
      author?: string;
      explicitPost?: boolean;
      responseInvocationId?: string;
      block?: Record<string, unknown>;
    } = {},
  ) => {
    const value: Stored = {
      id,
      threadId: thread,
      userId: owner,
      catId: options.author ?? null,
      ...(options.author
        ? { from: { kind: 'agent', catId: options.author } }
        : { from: { kind: 'user', userId: owner } }),
      content,
      mentions: [],
      timestamp: 5_000,
      sourceRevision: 'other-source-revision',
      ...(options.responseInvocationId ? { origin: 'stream' } : {}),
      ...(options.block ? { extra: { rich: { v: 1, blocks: [options.block] } } } : {}),
      publication: {
        explicitPost: options.explicitPost ?? false,
        ...(options.responseInvocationId ? { responseInvocationId: options.responseInvocationId } : {}),
        timelineOrderAt: 5_000,
        threadTitle: thread,
        sourceDigest: 'a'.repeat(64),
        attribution: { speaker: options.author ?? 'user' },
      },
    };
    messages.set(id, value);
    return value;
  };
  const sourceText = 'A confirmed statement.';
  add('source', threadId, sourceText);
  const { content, revision } = projectPublishedContent({ content: sourceText });
  db.exec(
    "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES ('thread-original','thread','active','Original','now')",
  );
  db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES ('thread-original','msg-source',?,'now')",
  ).run(content);
  const selection = {
    threadId,
    messageId: 'source',
    contentRevision: revision,
    quote: sourceText,
    reason: 'Confirmed statement',
  };
  const prepare = {
    kind: 'prepare',
    operationId: 'op',
    input: { query: 'remember that agreement', sort: 'time' },
    selections: [selection],
  } satisfies Command;
  let action: PluginActionContext;
  const messaging: AnswerPublicationMessaging = {
    async get(id) {
      return messages.get(id) ?? null;
    },
    async readPublished(ref) {
      if ('messageId' in ref && ref.messageId === 'source') {
        if (!witness.eligible) return null;
        witness.selections++;
      }
      const entry =
        'messageId' in ref
          ? messages.get(ref.messageId)
          : [...messages.values()].find((value) => value.publication.responseInvocationId === ref.invocationId);
      return entry?.threadId === ref.threadId ? entry : null;
    },
    async beginPublishedSnapshot() {
      return { snapshotId: 'fixture-snapshot' };
    },
    async finishPublishedSnapshot(id) {
      assert.equal(id, 'fixture-snapshot');
      witness.finish++;
      return true;
    },
    async appendRichAttachment(input) {
      const entry = messages.get(input.messageId);
      if (!entry || entry.threadId !== input.threadId || entry.userId !== action.userId || entry.catId !== action.catId)
        return null;
      const blockId = input.block.id;
      if (typeof blockId !== 'string') return null;
      const existing = entry.publication.richAttachments?.find((row) => row.blockId === blockId);
      const row: PluginRichAttachment = {
        pluginId: 'official.memory',
        blockId,
        reference: input.reference,
        referenceRevision: input.referenceRevision,
        ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      };
      if (existing) assert.deepEqual(existing, row);
      else messages.set(entry.id, { ...entry, publication: { ...entry.publication, richAttachments: [row] } });
      if (witness.lostAck) {
        witness.lostAck = false;
        throw new Error('lost attachment acknowledgement');
      }
      return { messageId: entry.id, blockId };
    },
  };
  const run = (input: Command, context: Partial<PluginActionContext> = {}) => {
    action = {
      userId: owner,
      threadId,
      catId,
      invocationId: turnId,
      producerKind: 'invocation',
      async assertCurrent() {
        if (witness.finish > 0) witness.afterSelection?.();
      },
      ...context,
    };
    return dispatchSearchAnswerPublication({ db, runWrite: async (work) => work() }, messaging, action, {
      operation: 'search.answer.publication',
      input,
    }).then(searchAnswerPublicationResultSchema.parse);
  };
  const row = (ref: string) =>
    db
      .prepare<
        [string],
        {
          bound_message_id: string | null;
          recovery_order: number | null;
          state: string;
        }
      >('SELECT bound_message_id,recovery_order,state FROM message_search_answer_publications WHERE publication_ref=?')
      .get(ref);
  const post = (id: string, thread: string, plan: { blockId: string; publicationRef: string }) =>
    add(id, thread, 'public answer', {
      author: catId,
      explicitPost: true,
      block: {
        kind: 'card',
        v: 1,
        id: plan.blockId,
        title: '',
        meta: { domain: 'message-search-answer', publicationRef: plan.publicationRef },
      },
    });
  return { add, post, messages, witness, run, row, db, prepare, selection };
}

test('draft selection, direct publication, lost acknowledgement and forward retain the same original message', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.run({ ...f.prepare, selections: undefined }), {
    kind: 'failure',
    error: 'selection_invalid',
    message: 'Select source quotations before preparing a new answer',
    statusCode: 409,
  });
  const draft = await f.run(f.prepare);
  if (draft.kind !== 'draft' || draft.status !== 'prepared' || !('responseJson' in draft)) assert.fail();
  assert.equal(JSON.parse(draft.responseJson).results[0].selection.quote, f.selection.quote);
  assert.equal(draft.changedSources, 0);
  assert.equal(draft.decisionUpdated, false);
  assert.deepEqual(draft.readRefs, [
    {
      kind: 'message',
      threadId,
      messageId: 'source',
      expectedRevision: f.selection.contentRevision,
    },
  ]);
  assert.deepEqual(
    await f.run({
      ...f.prepare,
      selections: [{ ...f.selection, reason: 'a changed selection reason' }],
    }),
    { kind: 'failure', error: 'operation_conflict' },
  );

  const request = { publicationRef: draft.publicationRef };
  const post = { kind: 'prepare_post', request } as const;
  assert.deepEqual(await f.run(post, { producerKind: 'agent-key' }), { kind: 'post_plan', binding: null });
  const plan = await f.run(post);
  if (plan.kind !== 'post_plan' || !plan.binding) assert.fail();
  const original = f.post('original-post', threadId, plan.binding);
  const write = { kind: 'publish_post', request, messageId: original.id } as const;
  f.witness.lostAck = true;
  await assert.rejects(f.run(write), /lost attachment acknowledgement/);
  assert.equal(f.row(draft.publicationRef)?.bound_message_id, original.id);
  assert.notEqual(f.row(draft.publicationRef)?.recovery_order, null);
  const replay = await f.run(f.prepare);
  assert.ok(replay.kind === 'draft' && replay.status === 'published');
  assert.equal(replay.publicationRef, draft.publicationRef);
  assert.equal(f.row(draft.publicationRef)?.recovery_order, null);
  assert.deepEqual(await f.run(write), { kind: 'attachment', attached: true });
  assert.deepEqual(await f.run({ ...post, existingMessageId: 'wrong' }), { kind: 'post_plan', binding: null });

  const forward = {
    publicationRef: draft.publicationRef,
    source: { messageId: original.id, blockId: plan.binding.blockId },
  };
  const context = { threadId: 'forwarded' };
  const forwardPlan = await f.run({ kind: 'prepare_post', request: forward }, context);
  if (forwardPlan.kind !== 'post_plan' || !forwardPlan.binding) assert.fail();
  f.post('copy', context.threadId, forwardPlan.binding);
  assert.deepEqual(await f.run({ kind: 'publish_post', request: forward, messageId: 'copy' }, context), {
    kind: 'attachment',
    attached: true,
  });
  assert.equal(f.messages.get('copy')?.publication.richAttachments?.[0].sourceMessageId, original.id);
  assert.equal(f.row(draft.publicationRef)?.bound_message_id, original.id);
  f.witness.eligible = false;
  assert.deepEqual(await f.run({ kind: 'prepare_post', request: forward }, context), {
    kind: 'post_plan',
    binding: null,
  });
  assert.deepEqual(await f.run(f.prepare), {
    kind: 'draft',
    status: 'unavailable',
    publicationRef: draft.publicationRef,
  });
});

test('only the exact completed member response recovers and cancellation records a terminal failed draft', async (t) => {
  const f = fixture(t);
  const drafted = await f.run(f.prepare);
  assert.ok(drafted.kind === 'draft' && drafted.status === 'prepared');
  const id = 'committed-response';
  f.add(id, threadId, 'response body', { author: catId });
  const publish = { kind: 'publish_response', messageId: id } as const;
  assert.deepEqual(await f.run(publish), { kind: 'attachment', attached: false });
  assert.equal(f.row(drafted.publicationRef)?.bound_message_id, null);
  f.add(id, threadId, 'response body', { author: catId, responseInvocationId: turnId });
  assert.deepEqual(await f.run({ ...publish, messageId: 'substituted-target' }), {
    kind: 'attachment',
    attached: false,
  });
  assert.deepEqual(await f.run(publish), { kind: 'attachment', attached: true });
  assert.equal(f.row(drafted.publicationRef)?.bound_message_id, id);
  assert.equal(f.row(drafted.publicationRef)?.recovery_order, null);
  assert.deepEqual(await f.run({ ...f.prepare, operationId: 'other-operation-same-invocation' }), {
    kind: 'failure',
    error: 'invocation_conflict',
  });

  const controller = new AbortController();
  const cancelled = { ...f.prepare, operationId: 'cancelled-operation' };
  const context = { invocationId: 'cancelled-turn' };
  f.witness.finish = 0;
  f.witness.afterSelection = () => controller.abort();
  assert.deepEqual(await f.run(cancelled, { ...context, signal: controller.signal }), {
    kind: 'failure',
    error: 'unavailable',
  });
  f.witness.afterSelection = undefined;
  const retry = await f.run(cancelled, context);
  assert.ok(retry.kind === 'draft' && retry.status === 'failed');
  assert.equal(f.row(retry.publicationRef)?.bound_message_id, null);
});

test('a registered Agent Key must receive exact accepted-use authority before a new draft and cannot publish responses', async (t) => {
  const f = fixture(t);
  const key = { producerKind: 'agent-key', invocationId: 'registered-key' } as const;
  const prepare = { ...f.prepare, acceptedUseRef: 'accepted-source' };
  assert.deepEqual(await f.run(prepare, key), { kind: 'failure', error: 'accepted_use_required' });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM message_search_answer_publications').pluck().get(), 0);
  assert.deepEqual(
    await f.run(prepare, { ...key, acceptedSource: { threadId: 'foreign', messageId: 'accepted-source' } }),
    { kind: 'failure', error: 'accepted_use_required' },
  );
  const drafted = await f.run(prepare, { ...key, acceptedSource: { threadId, messageId: 'accepted-source' } });
  assert.ok(drafted.kind === 'draft' && drafted.status === 'prepared');
  const retry = await f.run(prepare, key);
  assert.ok(retry.kind === 'draft' && retry.publicationRef === drafted.publicationRef);
  const request = { publicationRef: drafted.publicationRef };
  const plan = await f.run({ kind: 'prepare_post', request }, key);
  if (plan.kind !== 'post_plan' || !plan.binding) assert.fail();
  const message = f.post('key-post', threadId, plan.binding);
  assert.deepEqual(await f.run({ kind: 'publish_post', request, messageId: message.id }, key), {
    kind: 'attachment',
    attached: true,
  });
  await assert.rejects(f.run({ kind: 'publish_response', messageId: message.id }, key), /access_denied/);
});
