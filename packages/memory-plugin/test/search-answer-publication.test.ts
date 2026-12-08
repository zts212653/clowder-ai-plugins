import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import {
  type MemorySearchAnswerPublicationPort,
  type SearchAnswerPublicationBinding,
  type SearchAnswerPublicationScope,
  searchAnswerPublicationResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import Database from 'better-sqlite3';
import { dispatchSearchAnswerPublication } from '../src/operations/search-answer-publication.js';

const ownerUserId = 'owner';
const threadId = 'original';
const producer = { kind: 'invocation' as const, id: 'turn', catId: 'clerk' };
const selection = { messageId: 'source', excerpt: 'a confirmed statement' };
const responseJson = JSON.stringify({
  searchId: 'saved-selection',
  results: [{ messageId: 'source', threadId, contentRevision: 'rev-a', note: 'selected coordinates' }],
  meta: { answerSelection: { preserved: true }, decision: { changed: true } },
});
const projected = { kind: 'projection' as const, responseJson, changedSources: 1, decisionUpdated: true };
const prepare = {
  kind: 'prepare',
  ownerUserId,
  threadId,
  producer,
  operationId: 'op',
  input: { query: 'remember that agreement', sort: 'time' },
  selections: [selection],
} satisfies SearchAnswerPublicationScope;
type Stored = {
  id: string;
  threadId: string;
  owner: string;
  cat: string;
  card?: string;
  explicitPost: boolean;
  stream: boolean;
  completed?: boolean;
  binding?: SearchAnswerPublicationBinding;
};

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const messages = new Map<string, Stored>();
  let scope: SearchAnswerPublicationScope = prepare;
  const witness = {
    selected: 0,
    lostAck: false,
    eligible: true,
    destinationReads: 0,
    secondCheck: undefined as (() => void) | undefined,
  };
  const native: MemorySearchAnswerPublicationPort = {
    async dispatchScope() {
      return scope;
    },
    async checkDestination({ ownerUserId, threadId }) {
      assert.equal(ownerUserId, 'owner');
      assert.ok(['original', 'forwarded'].includes(threadId));
      witness.destinationReads++;
      if (witness.destinationReads === 2) witness.secondCheck?.();
      return true;
    },
    async prepareSelectedAnswer() {
      assert.equal(scope.kind, 'prepare');
      witness.selected++;
      return projected;
    },
    async projectAnswerSnapshot({ publicationRef, responseJson: raw }) {
      assert.match(publicationRef, /^message-search-answer:/);
      assert.equal(raw, responseJson);
      return witness.eligible
        ? projected
        : { ...projected, responseJson: JSON.stringify({ searchId: 'saved-selection', results: [] }) };
    },
    async readAnswerMessage({ ownerUserId, threadId, target, blockId }) {
      const found =
        target.kind === 'message' ? messages.get(target.id) : messages.get('response:' + target.invocationId);
      return found?.owner === ownerUserId && found.threadId === threadId
        ? {
            id: found.id,
            threadId: found.threadId,
            agentCatId: found.cat,
            explicitPost: found.explicitPost,
            stream: found.stream,
            readable: true,
            hasCandidateCard: found.card === blockId,
            ...(found.binding ? { binding: found.binding } : {}),
            ...(found.stream ? { response: { invocationId: producer.id, completed: !!found.completed } } : {}),
          }
        : null;
    },
    async proveForwardedAnswer({ ownerUserId, source, boundMessageId, boundBlockId, responseDigest }) {
      const published = messages.get(boundMessageId);
      return (
        witness.eligible &&
        published?.owner === ownerUserId &&
        source.messageId === published.id &&
        source.blockId === boundBlockId &&
        published.binding?.responseDigest === responseDigest
      );
    },
    async attachAnswerMessage({ ownerUserId, threadId, catId, messageId, binding }) {
      const message = messages.get(messageId);
      if (!message || message.owner !== ownerUserId || message.threadId !== threadId || message.cat !== catId)
        return false;
      if (message.binding) assert.deepEqual(message.binding, binding);
      message.binding = binding;
      message.card = binding.blockId;
      if (witness.lostAck) {
        witness.lostAck = false;
        throw new Error('lost attachment acknowledgement');
      }
      return true;
    },
  };
  const source = {
    async caller() {
      if (scope.kind === 'recover')
        return {
          userId: 'system',
          viewer: { type: 'user' as const },
          threadId: 'boot',
          invocationId: 'boot',
        };
      return {
        userId: scope.ownerUserId,
        viewer: { type: 'cat' as const, catId: scope.producer.catId },
        threadId: scope.threadId,
        invocationId: scope.producer.id,
      };
    },
    async assertCurrent() {},
  };
  const run = (using: SearchAnswerPublicationScope) => {
    scope = using;
    return dispatchSearchAnswerPublication({ db, runWrite: async (work) => work() }, source, native, {
      operation: 'search.answer.publication',
      input: {},
    }).then(searchAnswerPublicationResultSchema.parse);
  };
  const row = (ref: string) =>
    db
      .prepare(
        'SELECT bound_message_id, recovery_order, state FROM message_search_answer_publications WHERE publication_ref=?',
      )
      .get(ref) as { bound_message_id: string | null; recovery_order: number | null; state: string } | undefined;
  return { messages, witness, run, row };
}

test('draft annotation, explicit publication, lost acknowledgement recovery and forward retain the same original message', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.run({ ...prepare, selections: undefined }), {
    kind: 'failure',
    error: 'selection_invalid',
    message: 'Select source quotations before preparing a new answer',
    statusCode: 409,
  });
  const draft = await f.run(prepare);
  assert.ok(draft.kind === 'draft' && draft.status === 'prepared');
  assert.equal(draft.responseJson, responseJson);
  assert.equal(draft.changedSources, 1);
  assert.equal(draft.decisionUpdated, true);
  assert.deepEqual(draft.readRefs, [{ kind: 'message', threadId, messageId: 'source', expectedRevision: 'rev-a' }]);
  assert.deepEqual(await f.run({ ...prepare, selections: [{ ...selection, excerpt: 'a changed quotation' }] }), {
    kind: 'failure',
    error: 'operation_conflict',
  });
  const request = { publicationRef: draft.publicationRef };
  const post = {
    kind: 'prepare_post',
    ownerUserId,
    producer,
    threadId,
    request,
  } satisfies SearchAnswerPublicationScope;
  assert.deepEqual(await f.run({ ...post, producer: { ...producer, kind: 'agent_key' } }), {
    kind: 'post_plan',
    binding: null,
  });
  const plan = await f.run(post);
  assert.ok(plan.kind === 'post_plan' && plan.binding);

  const original = {
    id: 'original-post',
    threadId,
    owner: ownerUserId,
    cat: producer.catId,
    explicitPost: true,
    stream: false,
    card: plan.binding.blockId,
  };
  f.messages.set(original.id, original);
  const write = { ...post, kind: 'publish_post', messageId: original.id } as const;
  f.witness.lostAck = true;
  await assert.rejects(f.run(write), /lost attachment acknowledgement/);
  assert.equal(f.row(draft.publicationRef)?.bound_message_id, original.id);
  assert.notEqual(f.row(draft.publicationRef)?.recovery_order, null);
  assert.deepEqual(await f.run({ kind: 'recover' }), { kind: 'recovery', scanned: 1, deferred: 0, hasMore: false });
  assert.equal(f.row(draft.publicationRef)?.recovery_order, null);
  assert.deepEqual(await f.run(write), { kind: 'attachment', attached: true });
  const replay = await f.run(prepare);
  assert.ok(replay.kind === 'draft' && replay.status === 'published');
  assert.equal(replay.publicationRef, draft.publicationRef);
  assert.equal(f.witness.selected, 1);
  assert.deepEqual(await f.run({ ...post, existingMessageId: 'wrong' }), { kind: 'post_plan', binding: null });

  const forwarded = {
    ...post,
    threadId: 'forwarded',
    request: { ...request, source: { messageId: original.id, blockId: plan.binding.blockId } },
  };
  const forwardPlan = await f.run(forwarded);
  assert.ok(forwardPlan.kind === 'post_plan' && forwardPlan.binding);
  f.messages.set('copy', {
    id: 'copy',
    threadId: 'forwarded',
    owner: ownerUserId,
    cat: producer.catId,
    explicitPost: true,
    stream: false,
    card: forwardPlan.binding.blockId,
  });
  assert.deepEqual(await f.run({ ...forwarded, kind: 'publish_post', messageId: 'copy' }), {
    kind: 'attachment',
    attached: true,
  });
  assert.equal(f.messages.get('copy')?.binding?.forwardedFromMessageId, original.id);
  assert.equal(f.row(draft.publicationRef)?.bound_message_id, original.id);
  f.witness.eligible = false;
  assert.deepEqual(await f.run(forwarded), { kind: 'post_plan', binding: null });
  assert.deepEqual(await f.run(prepare), {
    kind: 'draft',
    status: 'unavailable',
    publicationRef: draft.publicationRef,
  });
  assert.equal(f.witness.selected, 1);
});

test('only an actually completed response recovers and cancellation records a terminal failed draft', async (t) => {
  const f = fixture(t);
  const drafted = await f.run(prepare);
  assert.ok(drafted.kind === 'draft' && drafted.status === 'prepared');
  const message: Stored = {
    id: 'response:' + producer.id,
    threadId,
    owner: ownerUserId,
    cat: producer.catId,
    explicitPost: false,
    stream: true,
    completed: false,
  };
  f.messages.set(message.id, message);
  const publish = { kind: 'publish_response', ownerUserId, producer, threadId, messageId: message.id } as const;
  assert.deepEqual(await f.run(publish), { kind: 'attachment', attached: false });
  const pass = await f.run({ kind: 'recover' });
  assert.deepEqual(pass, { kind: 'recovery', scanned: 1, deferred: 0, hasMore: false });
  assert.equal(f.row(drafted.publicationRef)?.bound_message_id, null);
  message.completed = true;
  assert.deepEqual(await f.run({ kind: 'recover' }), { kind: 'recovery', scanned: 1, deferred: 0, hasMore: false });
  assert.equal(f.row(drafted.publicationRef)?.bound_message_id, message.id);
  assert.equal(f.row(drafted.publicationRef)?.recovery_order, null);

  assert.deepEqual(await f.run({ ...prepare, operationId: 'other-operation-same-invocation' }), {
    kind: 'failure',
    error: 'invocation_conflict',
  });
  const controller = new AbortController();
  const cancelled = { ...prepare, operationId: 'cancelled-operation', producer: { ...producer, id: 'cancelled-turn' } };
  f.witness.destinationReads = 0;
  f.witness.secondCheck = () => controller.abort();
  assert.deepEqual(await f.run({ ...cancelled, signal: controller.signal }), { kind: 'failure', error: 'unavailable' });
  const retry = await f.run(cancelled);
  assert.ok(retry.kind === 'draft' && retry.status === 'failed');
  assert.equal(f.row(retry.publicationRef)?.bound_message_id, null);
  assert.equal(f.witness.selected, 3);
});

test('a registered Agent Key can publish its explicit post and never acquires normal-response recovery authority', async (t) => {
  const f = fixture(t);
  const key = { kind: 'agent_key' as const, id: 'registered-key', catId: producer.catId };
  const draft = await f.run({ ...prepare, producer: key });
  assert.ok(draft.kind === 'draft' && draft.status === 'prepared');
  const request = { publicationRef: draft.publicationRef };
  const boundary = { ownerUserId, producer: key, threadId };
  const plan = await f.run({ ...boundary, kind: 'prepare_post', request });
  assert.ok(plan.kind === 'post_plan' && plan.binding);
  f.messages.set('key-post', {
    id: 'key-post',
    threadId,
    owner: ownerUserId,
    cat: producer.catId,
    explicitPost: true,
    stream: false,
    card: plan.binding.blockId,
  });
  assert.deepEqual(await f.run({ ...boundary, kind: 'publish_post', request, messageId: 'key-post' }), {
    kind: 'attachment',
    attached: true,
  });
  assert.deepEqual(await f.run({ kind: 'recover' }), { kind: 'recovery', scanned: 0, deferred: 0, hasMore: false });
  await assert.rejects(f.run({ ...boundary, kind: 'publish_response', messageId: 'key-post' }), /access_denied/);
});
