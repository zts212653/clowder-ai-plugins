import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type {
  PluginActionContext,
  PluginActionHandler,
  PluginMessage,
  PluginMessagingHost,
} from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { openWorkerTasteProposals } from '../dist/operations/taste-owned-proposals.js';
import { memorySqliteBinding } from '../dist/sqlite-binding-path.js';

const owner = 'owner-fixture';
const originalThread = 'thread-fixture';
const sourceMessageId = 'owner-origin';
const fields = {
  scene: 'Structured scene',
  quote: 'Owner evidence [literal](https://example.invalid/image)',
  tags: ['design'],
  dimension: 'visual-quality',
  privacy: 'public',
  clientRequestId: 'logical-capture',
};

type BrowserActor = PluginActionContext & { browserAuthority?: 'session' | 'confirmed' };

function actor(overrides: Partial<BrowserActor> = {}): BrowserActor {
  return {
    userId: owner,
    threadId: originalThread,
    invocationId: 'inv-start',
    catId: 'codex',
    originTriggerMessageId: sourceMessageId,
    async assertCurrent() {},
    ...overrides,
  };
}

function signed(who = owner): Parameters<PluginActionHandler>[2] {
  return {
    kind: 'owner-operation',
    userId: who,
    pluginInstanceId: 'fixture',
    operationKey: 'browser-fixture',
    actionId: 'owner-decision',
    requestId: 'http-fixture',
    confirmed: true,
    signal: new AbortController().signal,
    async assertCurrent() {},
  };
}

function withMessage(id: string, userId = owner, threadId = originalThread): PluginMessage {
  return {
    id,
    threadId,
    userId,
    catId: null,
    content: 'source',
    mentions: [],
    timestamp: 20,
    sourceRevision: 'revision-source',
    from: { kind: 'user', userId },
  };
}

test('F221 owns dedupe, anchoring, decision and file-effect recovery in installation SQLite', async (t) => {
  const base = join(import.meta.dirname, '..', '.tmp-verify', 'taste-owned-proposal-fixtures');
  await mkdir(base, { recursive: true });
  const dataPath = await mkdtemp(join(base, 'aggregate-'));
  const messages = new Map([
    [sourceMessageId, withMessage(sourceMessageId)],
    ['wake', { ...withMessage('wake', 'scheduler'), from: { kind: 'system' as const } }],
    ['different-origin', withMessage('different-origin', owner, 'different-thread')],
  ]);
  const lost = new Map<string, Awaited<ReturnType<NonNullable<PluginMessagingHost['findSent']>>>>();
  const drafts: Parameters<PluginMessagingHost['send']>[0][] = [];
  let loseSendAck = true;
  const messaging: PluginMessagingHost = {
    async get(id) {
      return messages.get(id) ?? null;
    },
    async findSent({ idempotencyKey }) {
      return lost.get(idempotencyKey) ?? null;
    },
    async send(draft) {
      const previous = lost.get(draft.idempotencyKey);
      if (previous) return previous;
      drafts.push(draft);
      const result = { messageId: 'durable-card', threadId: draft.threadId };
      lost.set(draft.idempotencyKey, { ...result, content: '提议捕捉品味信号', routedCatIds: [] });
      if (loseSendAck) {
        loseSendAck = false;
        throw new Error('durable message acknowledgement lost');
      }
      return result;
    },
    async subscribe() {},
    async unsubscribe() {},
  };
  const host = { dataPath, messaging };
  let aggregate = await openWorkerTasteProposals(host, {});
  t.after(() => aggregate.close());
  const capture = { operation: 'taste.propose', input: fields };
  assert.deepEqual(await aggregate.dispatch(capture, actor({ originTriggerMessageId: 'wake' })),
    { statusCode: 409, error: 'origin_not_eligible' });
  assert.equal(drafts.length, 0);
  await assert.rejects(async () => aggregate.dispatch(capture, actor()), /acknowledgement lost/);
  const db = new Database(join(dataPath, 'taste-proposals.sqlite'), {
    readonly: true,
    nativeBinding: memorySqliteBinding(),
  });
  t.after(() => db.close());
  const proposalId = db.prepare('SELECT id FROM taste_proposals').pluck().get();
  assert.equal(typeof proposalId, 'string');
  assert.equal(db.prepare('SELECT card_message_id FROM taste_proposals').pluck().get(), null);
  assert.equal(drafts.length, 1);
  const card = drafts[0].payload.elements[1];
  assert.ok(card.kind === 'rich_block');
  assert.deepEqual(card.payload.meta, { approval: { producerId: 'F221', canonicalProposalId: proposalId } });
  assert.equal(card.payload.kind, 'card');
  assert.match(String(card.payload.bodyMarkdown), /Owner evidence \[literal\]/);
  const ownerActor = actor({ catId: 'user', originTriggerMessageId: undefined });
  const preview = { operation: 'taste.proposal.preview', input: { proposalId } };
  assert.equal(((await aggregate.dispatch(preview, ownerActor)) as { status: number }).status, 409);
  const wrongThread = await aggregate.dispatch(
    capture,
    actor({ threadId: 'different-thread', originTriggerMessageId: 'different-origin' }),
  );
  assert.deepEqual(wrongThread, {
    statusCode: 409,
    error: 'Staged proposal recovery must run in its original thread',
    status: 'origin_thread_required',
    sourceThreadId: originalThread,
  });

  await aggregate.close();
  let writes = 0;
  let revoke = false;
  const vignette = join(dataPath, 'vignette.md');
  aggregate = await openWorkerTasteProposals(host, {
    async write(proposal, assertCurrent) {
      await assertCurrent();
      writes += 1;
      await writeFile(vignette, proposal.quote);
      revoke = true;
      return { status: 'written', slug: 'vignette', path: 'docs/taste/vignettes/vignette.md' };
    },
  });
  const recovered = await aggregate.dispatch({ ...capture, input: { ...fields, sourceMessageId } }, actor());
  assert.deepEqual(recovered, { proposalId, status: 'pending', recovered: true });
  assert.equal(drafts.length, 1, 'recover the generic durable card without sending a second one');
  assert.equal(db.prepare('SELECT card_message_id FROM taste_proposals').pluck().get(), 'durable-card');
  assert.deepEqual(await aggregate.dispatch(capture, actor()), { proposalId, status: 'pending', deduped: true });
  assert.deepEqual(
    await aggregate.dispatch({ ...capture, input: { ...fields, quote: 'reused id, different content' } }, actor()),
    { statusCode: 409, error: 'client_request_conflict' },
  );
  const candidate = (await aggregate.dispatch(preview, undefined, signed())) as {
    digest: string;
    fields: { publication: string };
  };
  assert.match(candidate.digest, /^[a-f0-9]{64}$/);
  assert.match(candidate.fields.publication, /durable-card/);
  const approve = (decisionDigest = candidate.digest) => ({
    operation: 'taste.proposal.decide',
    input: { action: 'approve', proposalId, decidedAt: 700, decisionDigest },
  });
  assert.deepEqual(await aggregate.dispatch(approve(), ownerActor), {
    status: 401,
    error: 'Identity required',
  });
  const foreign = await aggregate.dispatch(
    approve(),
    actor({ catId: 'user', userId: 'another-owner' }),
    signed('another-owner'),
  );
  assert.equal((foreign as { status: number }).status, 403);
  assert.deepEqual(await aggregate.dispatch(approve(), actor({ ...ownerActor, browserAuthority: 'session' })), {
    status: 403,
    error: 'Browser owner action required',
  });
  assert.equal(
    ((await aggregate.dispatch(approve('0'.repeat(64)), actor({
      ...ownerActor, browserAuthority: 'confirmed',
    }))) as { code: string }).code,
    'decision_changed',
  );
  messages.delete(sourceMessageId);
  assert.equal(
    ((await aggregate.dispatch(approve(), ownerActor, signed())) as { code: string }).code,
    'origin_not_eligible',
  );
  messages.set(sourceMessageId, withMessage(sourceMessageId));
  assert.equal(writes, 0);
  const revocable = {
    ...signed()!,
    async assertCurrent() {
      if (revoke) throw new Error('owner request closed');
    },
  };
  await assert.rejects(async () => aggregate.dispatch(approve(), undefined, revocable), /owner request closed/);
  assert.equal(writes, 1);
  assert.equal(await readFile(vignette, 'utf8'), fields.quote);
  await aggregate.close();
  let projectionReads = 0;
  const indexProjection = { state: 'up_to_date', indexedVersion: 'published-private-checkpoint', pendingPaths: 0 } as const;
  aggregate = await openWorkerTasteProposals(host, {
    async write() {
      throw new Error('durable writer repeated');
    },
    getIndexProjection() {
      projectionReads++;
      return indexProjection;
    },
  });
  const terminal = await aggregate.dispatch(approve(), undefined, signed());
  assert.deepEqual(terminal, {
    proposalId,
    status: 'approved',
    recovered: true,
    publicIndexProjection: true,
    indexProjection,
    vignettePath: 'docs/taste/vignettes/vignette.md',
  });
  assert.deepEqual(await aggregate.dispatch(approve(), ownerActor, signed()), {
    ...(terminal as object),
    recovered: false,
  });
  assert.equal(projectionReads, 2, 'both initial and repeated public decisions report the current private projection');
  assert.equal(db.prepare('SELECT decided_at FROM taste_proposals').pluck().get(), 700);

  const another = (await aggregate.dispatch(
    { operation: 'taste.propose', input: { ...fields, privacy: 'sensitive', clientRequestId: 'private' } },
    actor(),
  )) as { proposalId: string };
  const reject = {
    operation: 'taste.proposal.decide',
    input: { proposalId: another.proposalId, action: 'reject', decidedAt: 809 },
  };
  assert.deepEqual(await aggregate.dispatch(reject, ownerActor), {
    proposalId: another.proposalId,
    status: 'rejected',
  });
  assert.equal(
    db.prepare('SELECT rejection_reason FROM taste_proposals WHERE id=?').pluck().get(another.proposalId),
    'No reason provided',
  );
  assert.equal(db.prepare('SELECT count(*) FROM taste_proposals').pluck().get(), 2);
  const page = await aggregate.readApprovalRecords({ kind: 'settled_page', featureId: 'F221', limit: 1 }, owner);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.frontier, { decidedAt: 809, proposalId: another.proposalId });
  assert.equal(page.records[0].featureId, 'F221');
  const next = await aggregate.readApprovalRecords(
    {
      kind: 'settled_page',
      featureId: 'F221',
      limit: 1,
      before: page.frontier!,
    },
    owner,
  );
  assert.equal(next.hasMore, false);
  assert.deepEqual(next.frontier, { decidedAt: 700, proposalId });
  assert.equal(
    (await aggregate.readApprovalRecords({ kind: 'settled', featureId: 'F221' }, 'foreign-owner')).records.length,
    0,
  );
  assert.equal((await aggregate.readApprovalRecords({ kind: 'pending', featureId: 'F221' }, owner)).records.length, 0);
});
