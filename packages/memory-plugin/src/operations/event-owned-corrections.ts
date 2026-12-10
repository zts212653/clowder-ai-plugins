import { randomUUID } from 'node:crypto';
import {
  type EventCorrectionCaptureResult,
  eventCorrectionCaptureDispatchSchema,
  eventCorrectionDispatchSchema,
  type MemoryApprovalPublication,
  type MemoryApprovalReadInput,
  type MemoryApprovalRecordPage,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type {
  ModulePluginHostShape,
  PluginActionHandler,
  PluginMessagingDraft,
  PluginMessagingHost,
} from '@clowder-ai/plugin-sdk';
import { eventMemoryRevision } from '../events/EventMemoryStore.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import {
  readC2EventCorrectionExport,
  type StoredEventCorrectionProposal as StoredProposal,
} from './event-correction-import.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'events' | 'runWrite'>;
type Messaging = Pick<PluginMessagingHost, 'get' | 'send'>;
type Threads = Pick<ModulePluginHostShape['threads'], 'get' | 'list'>;
type ActionActor = NonNullable<Parameters<PluginActionHandler>[1]> & {
  browserAuthority?: 'session' | 'confirmed';
  invocationLatest?: boolean;
};
type OwnerContext = Parameters<PluginActionHandler>[2];
type Origin = Extract<MemoryApprovalPublication, { state: 'anchored' }>['envelope']['originRef'];

const pending = "status IN ('pending', 'approving')";
const settled = "status IN ('approved', 'rejected')";
const missing = { status: 404 as const, error: 'Proposal not found' };
const foreign = {
  status: 403 as const,
  error: 'Proposal does not belong to the current user',
};
const notPending = { status: 409 as const, error: 'Proposal is not pending' };
const reasons = {
  unsupported_by_source: '原文不支持这个概括',
  outdated: '这条概括已经过时',
  not_applicable_here: '这次不适用',
} as const;

function proposalView(proposal: StoredProposal) {
  const {
    eventId: _eventId,
    ownerUserId: _owner,
    sourceInvocationId: _invocation,
    approvalOriginRef: _origin,
    publication: _publication,
    approvedBy: _approver,
    approvedAt: _accepted,
    rejectedAt: _rejected,
    rejectedBy: _rejecter,
    ...view
  } = proposal;
  return view;
}

function cardDraft(proposal: StoredProposal): PluginMessagingDraft & { threadId: string } {
  const patch = JSON.stringify(proposal.suggestedPatch, null, 2);
  const preview = patch.length > 800 ? patch.slice(0, 797) + '…' : patch;
  const fence = String.fromCharCode(96).repeat(
    Math.max(3, ...Array.from(preview.matchAll(/\x60+/g), ([run]) => run.length + 1)),
  );
  const id = 'event-memory-correction-' + proposal.proposalId;
  return {
    threadId: proposal.sourceThreadId,
    idempotencyKey: 'approval:F321:' + proposal.proposalId,
    payload: {
      provenance: { epistemicStatus: 'inference' },
      elements: [
        {
          elementId: 'title-' + id,
          kind: 'text',
          payload: { text: '提议更正事件记忆：' + proposal.eventId },
        },
        {
          elementId: id,
          kind: 'rich_block',
          payload: {
            id,
            kind: 'card',
            v: 1,
            tone: 'info',
            title: '提议更正一条事件记忆',
            bodyMarkdown: ['**原因：** ' + reasons[proposal.reason], '', fence + 'json', preview, fence].join('\n'),
            fields: [
              { label: '事件', value: proposal.eventId },
              { label: '原版本', value: proposal.expectedRevision },
              { label: '提议猫', value: proposal.sourceCatId },
            ],
            meta: {
              approval: {
                producerId: 'F321',
                canonicalProposalId: proposal.proposalId,
              },
            },
          },
        },
      ],
    },
  };
}

export async function openWorkerEventCorrections(
  storage: Storage,
  messaging: Messaging,
  { dataPath, threads, now = Date.now }: { dataPath?: string; threads: Threads; now?: () => number },
) {
  const { db, events, runWrite } = storage;
  await runWrite(() =>
    db.exec(
      'CREATE TABLE IF NOT EXISTS event_correction_proposals (' +
        'proposal_id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, client_request_id TEXT NOT NULL, ' +
        'event_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER, ' +
        'proposal_json TEXT NOT NULL, UNIQUE(owner_user_id, client_request_id));' +
        'CREATE INDEX IF NOT EXISTS idx_event_correction_pending ON event_correction_proposals ' +
        '(owner_user_id, event_id, created_at DESC, proposal_id) WHERE ' +
        pending +
        ';' +
        'CREATE INDEX IF NOT EXISTS idx_event_correction_settled ON event_correction_proposals ' +
        '(owner_user_id, decided_at DESC, proposal_id DESC) WHERE ' +
        settled +
        ';',
    ),
  );
  const byId = db.prepare<[string], StoredRow>(
    'SELECT proposal_json FROM event_correction_proposals WHERE proposal_id = ?',
  );
  const byRequest = db.prepare<[string, string], StoredRow>(
    'SELECT proposal_json FROM event_correction_proposals WHERE owner_user_id = ? AND client_request_id = ?',
  );
  const add = db.prepare(
    'INSERT INTO event_correction_proposals (proposal_id, owner_user_id, client_request_id, event_id, status, created_at, decided_at, proposal_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(owner_user_id, client_request_id) DO NOTHING',
  );
  const write = db.prepare(
    'UPDATE event_correction_proposals SET status = ?, proposal_json = ?, decided_at = ? WHERE proposal_id = ?',
  );
  const actionable = db.prepare<[string, string, number], StoredRow>(
    'SELECT proposal_json FROM event_correction_proposals WHERE owner_user_id = ? AND event_id = ? AND ' +
      pending +
      ' ORDER BY created_at DESC, proposal_id DESC LIMIT ?',
  );
  const count = db.prepare<[string, string], { count: number }>(
    'SELECT COUNT(*) AS count FROM event_correction_proposals WHERE owner_user_id = ? AND event_id = ? AND ' + pending,
  );
  const allPending = db.prepare<[string], StoredRow>(
    'SELECT proposal_json FROM event_correction_proposals WHERE owner_user_id = ? AND ' +
      pending +
      ' ORDER BY created_at DESC, proposal_id DESC',
  );
  const allSettled = db.prepare<[string, number, number, string | null, string | null, number], StoredRow>(
    'SELECT proposal_json, decided_at FROM event_correction_proposals WHERE owner_user_id = ? AND ' +
      settled +
      ' AND (decided_at < ? OR (decided_at = ? AND (? IS NULL OR proposal_id < ?))) ' +
      'ORDER BY decided_at DESC, proposal_id DESC LIMIT ?',
  );
  if (dataPath) {
    const history = await readC2EventCorrectionExport(dataPath);
    if (history.length)
      await runWrite(() =>
        db
          .transaction(() => {
            for (const { proposal, clientRequestId } of history) {
              const { proposalId, ownerUserId, eventId, status, createdAt, approvedAt, rejectedAt } = proposal;
              const existing = read(byId.get(proposalId));
              if (existing) {
                if (
                  existing.ownerUserId !== ownerUserId ||
                  read(byRequest.get(ownerUserId, clientRequestId))?.proposalId !== proposalId
                )
                  throw new Error('legacy_event_proposal_target_identity_conflict');
                continue;
              }
              const inserted = add.run(
                proposalId,
                ownerUserId,
                clientRequestId,
                eventId,
                status,
                createdAt,
                status === 'approved' || status === 'rejected' ? (approvedAt ?? rejectedAt ?? 0) : null,
                JSON.stringify(proposal),
              );
              if (!inserted.changes) throw new Error('legacy_event_proposal_target_request_conflict');
            }
          })
          .immediate(),
      );
  }
  const inFlight = new Map<string, Promise<unknown>>();

  function put(proposal: StoredProposal) {
    write.run(
      proposal.status,
      JSON.stringify(proposal),
      proposal.approvedAt ?? proposal.rejectedAt ?? null,
      proposal.proposalId,
    );
  }

  async function hasSource(owner: string, { threadId, messageId }: StoredProposal['source']) {
    const thread = await threads.get(threadId);
    if (!thread) return false;
    if (thread.createdBy !== owner) {
      if (thread.createdBy !== 'system') return false;
      if (threadId !== 'default' && !(await threads.list({ threadIds: [threadId] })).some(({ id }) => id === threadId))
        return false;
    }
    const message = await messaging.get(messageId);
    return Boolean(message?.threadId === threadId && message.userId === owner);
  }

  async function hasOrigin(owner: string, origin: Origin | undefined) {
    if (!origin) return false;
    if (origin.kind === 'event') return true;
    const message = await messaging.get(origin.messageId);
    return Boolean(
      message?.threadId === origin.threadId && (message.userId === owner || message.from?.kind === 'system'),
    );
  }

  async function capture(value: unknown, actor: ActionActor): Promise<EventCorrectionCaptureResult> {
    if (actor.catId === 'user') return { statusCode: 403, error: 'invalid_action' };
    const { input } = eventCorrectionCaptureDispatchSchema.parse(value);
    const { userId, catId, threadId, invocationId, originTriggerMessageId } = actor;
    await actor.assertCurrent();
    let proposal = read(byRequest.get(userId, input.clientRequestId));
    let inserted = false;
    if (!proposal) {
      if (actor.invocationLatest !== true) return { status: 'stale_ignored' };
      const event = events.getEvent(input.eventId);
      if (!event || event.ownerUserId !== userId || event.status !== 'active')
        return { statusCode: 404, error: 'Event not found' };
      if (eventMemoryRevision(event) !== input.expectedRevision)
        return {
          statusCode: 409,
          error: 'Revision changed',
          code: 'stale_revision',
        };
      if (!(await hasSource(userId, event)))
        return {
          statusCode: 409,
          error: 'Event source unavailable',
          code: 'source_unavailable',
        };

      const createdAt = now();
      const approvalOriginRef: Origin = originTriggerMessageId
        ? { kind: 'message', threadId, messageId: originTriggerMessageId }
        : {
            kind: 'event',
            anchor: 'invocation:' + invocationId,
            summary: 'Event memory correction from ' + catId,
            threadId,
          };
      if (!(await hasOrigin(userId, approvalOriginRef))) return { statusCode: 409, error: 'origin_not_eligible' };
      const staged: StoredProposal = {
        proposalId: 'proposal_' + randomUUID(),
        ownerUserId: userId,
        eventId: input.eventId,
        expectedRevision: input.expectedRevision,
        reason: input.reason,
        suggestedPatch: input.suggestedPatch,
        sourceCatId: catId,
        sourceThreadId: threadId,
        sourceInvocationId: invocationId,
        source: { threadId: event.threadId, messageId: event.messageId },
        approvalOriginRef,
        createdAt,
        status: 'pending',
        publication: { state: 'staged', stagedAt: createdAt },
      };
      proposal = await runWrite(async () => {
        await actor.assertCurrent();
        const result = add.run(
          staged.proposalId,
          userId,
          input.clientRequestId,
          input.eventId,
          'pending',
          createdAt,
          null,
          JSON.stringify(staged),
        );
        inserted = result.changes === 1;
        return inserted ? staged : read(byRequest.get(userId, input.clientRequestId));
      });
      if (!proposal)
        return {
          statusCode: 503,
          error: 'Proposal reservation in-flight',
          status: 'retryable',
          retryAfter: 1,
        };
    }
    const { proposalId, publication, status } = proposal;
    if (publication.state === 'staged' && proposal.sourceThreadId !== threadId) {
      return {
        statusCode: 409,
        error: 'Staged proposal recovery must run in its original thread',
        status: 'origin_thread_required',
        sourceThreadId: proposal.sourceThreadId,
      };
    }
    if (
      proposal.sourceCatId !== catId ||
      proposal.sourceThreadId !== threadId ||
      proposal.eventId !== input.eventId ||
      proposal.expectedRevision !== input.expectedRevision ||
      proposal.reason !== input.reason ||
      JSON.stringify(proposal.suggestedPatch) !== JSON.stringify(input.suggestedPatch)
    ) {
      return { statusCode: 409, error: 'client_request_conflict' };
    }
    if (!inserted && !(await hasOrigin(userId, proposal.approvalOriginRef)))
      return { statusCode: 409, error: 'origin_not_eligible' };
    if (publication.state !== 'staged') return { proposalId, status, deduped: true };
    await actor.assertCurrent();
    const delivery = await messaging.send(cardDraft(proposal));
    if (!(await hasSource(userId, delivery))) throw new Error('Event correction card is unavailable after publication');
    await runWrite(async () => {
      await actor.assertCurrent();
      const latest = read(byId.get(proposalId));
      if (latest?.publication.state !== 'staged' || !latest.approvalOriginRef) return;
      put({
        ...latest,
        publication: {
          state: 'anchored',
          envelope: {
            canonicalProposalId: proposalId,
            ownerUserId: userId,
            requesterCatId: catId,
            sourceFeatureId: 'F321',
            originRef: latest.approvalOriginRef,
            approvalCardRef: { threadId, messageId: delivery.messageId },
            createdAt: latest.createdAt,
          },
        },
      });
    });
    return { proposalId, status, ...(inserted ? {} : { recovered: true }) };
  }

  async function decide(value: unknown, actor: ActionActor | undefined, ownerContext: OwnerContext) {
    const request = eventCorrectionDispatchSchema.parse(value);
    if (request.operation === 'event.read_usage') throw new Error('Unexpected Event usage request');
    const decision = request.operation === 'event.correction.decide' ? request.input : undefined;
    if (actor && (actor.catId !== 'user' || (ownerContext && ownerContext.userId !== actor.userId))) return foreign;
    const owner = ownerContext ?? actor;
    const confirmed =
      actor?.browserAuthority === 'confirmed' || (ownerContext?.kind === 'owner-operation' && ownerContext.confirmed);
    if (decision && !confirmed) return { status: 403 as const, error: 'invalid_action' };
    if (!owner || (!ownerContext && !actor?.browserAuthority))
      return { status: 401 as const, error: 'Identity required' };
    const proposalId = request.input.proposalId;
    await owner.assertCurrent();
    const snapshot = read(byId.get(proposalId));
    if (!snapshot) return missing;
    if (snapshot.ownerUserId !== owner.userId) return foreign;
    if (!decision) return { proposal: proposalView(snapshot) };

    const next = (inFlight.get(proposalId) ?? Promise.resolve())
      .catch(() => {})
      .then(() => settle(snapshot, decision, owner));
    inFlight.set(proposalId, next);
    try {
      return await next;
    } finally {
      if (inFlight.get(proposalId) === next) inFlight.delete(proposalId);
    }
  }

  async function settle(
    snapshot: StoredProposal,
    decision: Extract<
      ReturnType<typeof eventCorrectionDispatchSchema.parse>,
      { operation: 'event.correction.decide' }
    >['input'],
    owner: { assertCurrent(): Promise<void>; userId: string },
  ) {
    const { proposalId, eventId, ownerUserId } = snapshot;
    await owner.assertCurrent();
    const proposal = read(byId.get(proposalId));
    if (!proposal) return missing;
    if (proposal.ownerUserId !== owner.userId) return foreign;
    if (decision.action === 'approve') {
      if (proposal.status === 'approved')
        return {
          proposalId,
          status: proposal.status,
          appliedRevision: proposal.appliedRevision,
        };
      if (proposal.status === 'rejected')
        return {
          status: 409 as const,
          error: 'Proposal already rejected',
          proposalStatus: proposal.status,
        };
    }
    if (proposal.publication.state === 'staged' || proposal.publication.state === 'tombstoned') {
      return {
        status: 409 as const,
        code: 'APPROVAL_PUBLICATION_NOT_ANCHORED' as const,
        error:
          'Approval publication ' +
          proposalId +
          ' is ' +
          proposal.publication.state +
          '; retry publication before deciding',
      };
    }
    if (decision.action === 'reject') {
      if (proposal.status !== 'pending') return notPending;
      return runWrite(async () => {
        await owner.assertCurrent();
        put({
          ...proposal,
          status: 'rejected',
          rejectedAt: now(),
          rejectedBy: ownerUserId,
          rejectionReason: decision.rejectionReason ?? 'No reason provided',
        });
        return { proposalId, status: 'rejected' as const };
      });
    }
    if (proposal.status === 'approving' && proposal.approvedBy !== ownerUserId)
      return {
        status: 409 as const,
        error: 'Proposal status changed concurrently',
      };

    const requestId = 'event-correction-proposal:' + proposalId;
    const prior = events.getOwnerActionEvidence(eventId, ownerUserId, requestId);
    const recoveredRevision = prior?.action === 'correct' ? prior.revision : undefined;
    if (recoveredRevision)
      return runWrite(async () => {
        await owner.assertCurrent();
        return finalize(recoveredRevision, true);
      });
    const event = events.getEvent(eventId);
    if (!event || event.ownerUserId !== ownerUserId) return rollback('not_available');
    if (eventMemoryRevision(event) !== proposal.expectedRevision) return rollback('stale_revision');
    if (!(await hasSource(ownerUserId, event))) return rollback('source_unavailable');
    return runWrite(async () => {
      await owner.assertCurrent();
      put({ ...proposal, status: 'approving', approvedBy: ownerUserId });
      const mutation = events.correctEvent({
        eventId,
        ownerUserId,
        expectedRevision: proposal.expectedRevision,
        requestId,
        patch: proposal.suggestedPatch,
        updatedAt: now(),
      });
      if (mutation.outcome === 'applied') return finalize(eventMemoryRevision(mutation.event), false);
      if (mutation.outcome === 'stale_revision' || mutation.outcome === 'not_available') {
        put({ ...proposal, status: 'pending', approvedBy: undefined });
        return failure(mutation.outcome);
      }
      throw new Error('Event correction returned an invalid mutation outcome');
    });

    function finalize(revision: string, replayed: boolean) {
      put({
        ...proposal!,
        status: 'approved',
        approvedBy: ownerUserId,
        approvedAt: now(),
        appliedRevision: revision,
      });
      return {
        proposalId,
        status: 'approved' as const,
        appliedRevision: revision,
        replayed,
      };
    }

    async function rollback(error: 'not_available' | 'stale_revision' | 'source_unavailable') {
      if (proposal?.status === 'approving')
        await runWrite(async () => {
          await owner.assertCurrent();
          put({ ...proposal, status: 'pending', approvedBy: undefined });
        });
      return failure(error);
    }
  }

  const dispatch: PluginActionHandler = (value, actor, ownerContext) => {
    if (value && typeof value === 'object' && 'operation' in value && value.operation === 'event.correction.propose')
      return actor ? capture(value, actor) : { statusCode: 403, error: 'invalid_action' };
    return decide(value, actor, ownerContext);
  };
  return {
    dispatch,
    countCorrections(owner: string, eventIds: readonly string[]) {
      return eventIds.map((eventId) => ({
        eventId,
        count: count.get(owner, eventId)?.count ?? 0,
      }));
    },
    listCorrections(owner: string, eventId: string) {
      return actionable.all(owner, eventId, 100).map((row) => proposalView(parse(row)));
    },
    async readApprovalRecords(input: MemoryApprovalReadInput, owner: string): Promise<MemoryApprovalRecordPage> {
      if (input.featureId !== 'F321') return { records: [], frontier: null, hasMore: false };
      let rows: StoredRow[];
      let hasMore = false;
      if (input.kind === 'pending') rows = allPending.all(owner);
      else if (input.kind === 'decision') {
        const row = byId.get(input.proposalId);
        rows = row && parse(row).ownerUserId === owner ? [row] : [];
      } else {
        const before = input.kind === 'settled_page' ? input.before : undefined;
        const time = before?.decidedAt ?? Number.MAX_SAFE_INTEGER;
        const id = before?.proposalId ?? null;
        const limit = input.limit ?? 50;
        rows = allSettled.all(owner, time, time, id, id, limit + 1);
        hasMore = rows.length > limit;
        if (hasMore) rows.pop();
      }
      const proposals = rows.map(parse);
      const last = proposals.at(-1);
      const time = rows.at(-1)?.decided_at ?? undefined;
      return {
        records: proposals.map((proposal) => ({ featureId: 'F321', proposal })),
        frontier:
          input.kind === 'settled_page' && last && time !== undefined
            ? { decidedAt: time, proposalId: last.proposalId }
            : null,
        hasMore,
      };
    },
  };
}

type StoredRow = { proposal_json: string; decided_at?: number | null };
function parse(row: StoredRow): StoredProposal {
  return JSON.parse(row.proposal_json);
}
function read(row: StoredRow | undefined) {
  return row && parse(row);
}
function failure(error: 'not_available' | 'stale_revision' | 'source_unavailable') {
  return {
    status: error === 'not_available' ? (404 as const) : (409 as const),
    error,
  };
}
