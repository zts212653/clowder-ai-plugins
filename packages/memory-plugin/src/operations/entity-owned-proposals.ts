import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type EntityProposalCaptureInput,
  type EntityProposalCaptureResult,
  type MemoryApprovalPublication,
  type MemoryApprovalReadInput,
  type MemoryApprovalRecordPage,
  type ProjectableMemoryApproval,
  entityProposalCaptureDispatchSchema,
  entityProposalDecisionDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { ModulePluginHostShape, PluginActionContext, PluginActionHandler, PluginMessagingDraft } from '@clowder-ai/plugin-sdk';
import {
  EntityConflictInvalidResolutionError,
  EntityConflictStaleError,
  EntityRegistryStore,
  EntitySurfaceConflictError,
} from '../entity/EntityRegistry.js';
import { applyEntityMentionMutation } from '../entity/project-entity-mentions.js';
import { publishEntityMentions } from '../entity/publish-entity-mentions.js';
import type { EntityRecord } from '../entity/registry-types.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { readC2EntityProposalExport } from './entity-proposal-import.js';

type EntityProposal = Extract<ProjectableMemoryApproval, { featureId: 'F260' }>['proposal'];
type Origin = Extract<MemoryApprovalPublication, { state: 'anchored' }>['envelope']['originRef'];
type Row = {
  id: string;
  owner_user_id: string;
  proposal_json: string;
  origin_json: string | null;
  decided_at: number | null;
  decision_fingerprint: string | null;
};
type Actor = PluginActionContext & { readonly browserAuthority?: 'session' | 'confirmed'; readonly signal?: AbortSignal };

const missing = { status: 404, error: 'Proposal not found' } as const;
const foreign = { status: 403, error: 'Proposal does not belong to the current user' } as const;
const originLost = { statusCode: 409, error: 'origin_not_eligible' } as const;
const retryable = {
  statusCode: 503, error: 'Proposal publication is still in-flight; retry shortly', status: 'retryable', retryAfter: 1,
} as const;

function captureFields(input: EntityProposalCaptureInput | EntityProposal) {
  const { entityId, entityType, canonicalName, aliases, stance, visibilityScope, provenance, rationale } = input;
  return { entityId, entityType, canonicalName, aliases, stance, visibilityScope, provenance, rationale };
}

function cardDraft(proposal: EntityProposal): PluginMessagingDraft & { threadId: string } {
  const { proposalId, entityId, entityType, canonicalName, aliases, stance, rationale, sourceCatId } = proposal;
  const title = '提议注册实体：' + canonicalName;
  const id = 'entity-proposal-' + proposalId;
  return {
    threadId: proposal.sourceThreadId,
    idempotencyKey: 'approval:F260:' + proposalId,
    payload: {
      provenance: { epistemicStatus: 'inference' },
      elements: [
        { elementId: 'title-' + proposalId, kind: 'text', payload: { text: title } },
        {
          elementId: id, kind: 'rich_block',
          payload: {
            id, kind: 'card', v: 1, title, bodyMarkdown: rationale, tone: 'info',
            fields: [
              { label: '实体 ID', value: entityId },
              { label: '类型', value: entityType },
              { label: '别名', value: aliases.join(', ') },
              { label: '立场', value: stance },
              { label: '提议猫', value: sourceCatId },
            ],
            meta: { approval: { producerId: 'F260', canonicalProposalId: proposalId } },
          },
        },
      ],
    },
  };
}

export function openWorkerEntityProposals(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  messaging: Pick<NonNullable<ModulePluginHostShape['messaging']>, 'get' | 'send'>,
  now = Date.now,
) {
  const { db } = storage;
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_entity_proposals (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      client_request_id TEXT,
      created_at INTEGER NOT NULL,
      proposal_json TEXT NOT NULL,
      origin_json TEXT,
      decided_at INTEGER,
      decision_fingerprint TEXT,
      effect_proof TEXT,
      UNIQUE(owner_user_id, client_request_id)
    );
    CREATE INDEX IF NOT EXISTS memory_entity_proposals_owner_pending
      ON memory_entity_proposals(owner_user_id, created_at DESC, id DESC) WHERE decided_at IS NULL;
    CREATE INDEX IF NOT EXISTS memory_entity_proposals_owner_history
      ON memory_entity_proposals(owner_user_id, decided_at DESC, id DESC) WHERE decided_at IS NOT NULL;
  `);
  const registry = new EntityRegistryStore(db);
  const byId = db.prepare<[string], Row>('SELECT * FROM memory_entity_proposals WHERE id=?');
  const byRequest = db.prepare<[string, string], Row>(
    'SELECT * FROM memory_entity_proposals WHERE owner_user_id=? AND client_request_id=?',
  );
  const insert = db.prepare(`
    INSERT INTO memory_entity_proposals (id, owner_user_id, client_request_id, created_at, proposal_json, origin_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const savePublication = db.prepare(
    'UPDATE memory_entity_proposals SET proposal_json=? WHERE id=? AND decided_at IS NULL',
  );
  const settle = db.prepare(`
    UPDATE memory_entity_proposals SET proposal_json=?, decided_at=?, decision_fingerprint=?, effect_proof=?
    WHERE id=? AND decided_at IS NULL
  `);
  const pending = db.prepare<[string], Row>(`
    SELECT * FROM memory_entity_proposals WHERE owner_user_id=? AND decided_at IS NULL
    ORDER BY created_at DESC, id DESC LIMIT 100
  `);
  const history = db.prepare<[string, number], Row>(`
    SELECT * FROM memory_entity_proposals WHERE owner_user_id=? AND decided_at IS NOT NULL
    ORDER BY decided_at DESC, id DESC LIMIT ?
  `);
  const historyBefore = db.prepare<[string, number, number, string | null, string | null, number], Row>(`
    SELECT * FROM memory_entity_proposals WHERE owner_user_id=? AND decided_at IS NOT NULL
    AND (decided_at<? OR (decided_at=? AND (? IS NULL OR id<?))) ORDER BY decided_at DESC, id DESC LIMIT ?
  `);
  const publishing = new Set<string>();
  const read = (row: Row): EntityProposal => JSON.parse(row.proposal_json);
  async function originCurrent(origin: Origin, proposal: Pick<EntityProposal, 'ownerUserId' | 'sourceThreadId'>) {
    if (origin.threadId !== undefined && origin.threadId !== proposal.sourceThreadId) return false;
    if (origin.kind === 'event') return true;
    const message = await messaging.get(origin.messageId);
    return message?.threadId === origin.threadId &&
      (message.userId === proposal.ownerUserId || message.from?.kind === 'system');
  }

  async function capture(value: unknown, actor?: Actor): Promise<EntityProposalCaptureResult> {
    const { input } = entityProposalCaptureDispatchSchema.parse(value);
    if (!actor || actor.catId === 'user') return { statusCode: 403, error: 'invalid_action' };
    const { userId, threadId, catId, invocationId, assertCurrent, originTriggerMessageId } = actor;
    await assertCurrent();
    const origin: Origin = originTriggerMessageId
      ? { kind: 'message', threadId, messageId: originTriggerMessageId }
      : { kind: 'event', threadId, anchor: 'invocation:' + invocationId, summary: 'Entity proposal from ' + catId };
    const candidate = {
      ...captureFields(input), ownerUserId: userId, sourceThreadId: threadId, sourceCatId: catId,
    };
    const existing = byRequest.get(userId, input.clientRequestId);
    let proposal = existing ? read(existing) : undefined;
    if (proposal?.publication?.state === 'staged' && proposal.sourceThreadId !== threadId) {
      return { statusCode: 409, error: 'Staged proposal recovery must run in its original thread',
        status: 'origin_thread_required', sourceThreadId: proposal.sourceThreadId };
    }
    if (proposal && (proposal.sourceThreadId !== threadId || proposal.sourceCatId !== catId ||
      !isDeepStrictEqual(captureFields(proposal), captureFields(input)))) {
      return { statusCode: 409, error: 'client_request_conflict' };
    }
    const savedOrigin: Origin | undefined = existing
      ? existing.origin_json ? JSON.parse(existing.origin_json) : undefined
      : origin;
    if (!savedOrigin || !(await originCurrent(savedOrigin, candidate))) return originLost;
    await assertCurrent();
    if (!proposal) {
      const createdAt = now();
      const proposalId = 'ep-' + createdAt + '-' + randomUUID();
      const staged = { ...candidate, proposalId, createdAt, status: 'pending' as const,
        publication: { state: 'staged' as const, stagedAt: createdAt } };
      const inserted = await storage.runWrite(async () => {
        await assertCurrent();
        if (byRequest.get(userId, input.clientRequestId)) return false;
        insert.run(proposalId, userId, input.clientRequestId, createdAt, JSON.stringify(staged), JSON.stringify(savedOrigin));
        return true;
      });
      if (!inserted) return retryable;
      proposal = staged;
    }
    const { proposalId, entityId, status } = proposal;
    if (!proposal.publication || proposal.publication.state === 'legacy_unanchored' ||
      proposal.publication.state === 'anchored') {
      return { proposalId, status, entityId, deduped: true };
    }
    if (proposal.publication.state !== 'staged') return originLost;
    if (publishing.has(proposalId)) return retryable;
    publishing.add(proposalId);
    try {
      const card = await messaging.send(cardDraft(proposal));
      if (card.threadId !== threadId) throw new Error('Entity approval card delivery thread mismatch');
      const anchored = {
        ...proposal,
        publication: { state: 'anchored' as const, envelope: {
          canonicalProposalId: proposalId, sourceFeatureId: 'F260' as const, ownerUserId: userId,
          requesterCatId: catId, originRef: savedOrigin,
          approvalCardRef: { threadId, messageId: card.messageId }, createdAt: proposal.createdAt,
        } },
      };
      await storage.runWrite(async () => {
        await assertCurrent();
        savePublication.run(JSON.stringify(anchored), proposalId);
      });
      return { proposalId, status, entityId, ...(existing ? { recovered: true as const } : {}) };
    } finally {
      publishing.delete(proposalId);
    }
  }

  async function decide(value: unknown, actor?: Actor, ownerContext?: Parameters<PluginActionHandler>[2]) {
    const { input } = entityProposalDecisionDispatchSchema.parse(value);
    if (actor && (actor.catId !== 'user' || (ownerContext && ownerContext.userId !== actor.userId))) return foreign;
    if (ownerContext?.kind === 'owner-http-request' && ownerContext.operation !== 'write') return foreign;
    if (!ownerContext && actor?.ownerAuthProvenance !== 'strict' && !actor?.browserAuthority) return foreign;
    const userId = ownerContext?.userId ?? actor?.userId;
    const assertCurrent = ownerContext?.assertCurrent ?? actor?.assertCurrent;
    if (!userId || !assertCurrent) return foreign;
    const signal = ownerContext?.signal ?? actor?.signal;
    const { proposalId, decidedAt } = input;
    signal?.throwIfAborted();
    return storage.runWrite(async () => {
      await assertCurrent();
      const row = byId.get(proposalId);
      if (!row) return missing;
      if (row.owner_user_id !== userId) return foreign;
      const proposal = read(row);
      if (proposal.visibilityScope !== 'workspace' && proposal.visibilityScope !== 'private:' + userId) return foreign;
      const already = {
        status: 409, error: 'Proposal already ' + proposal.status, proposalStatus: proposal.status,
      } as const;
      if (proposal.status === 'rejected') {
        return input.action === 'reject' ? { proposalId, status: 'rejected' as const, deduped: true as const } : already;
      }
      if (input.action === 'reject' && proposal.status === 'approved') return already;
      const state = proposal.publication?.state;
      if (state === 'staged' || state === 'tombstoned') return {
        status: 409, code: 'APPROVAL_PUBLICATION_NOT_ANCHORED',
        error: 'Approval publication ' + proposalId + ' is ' + state + '; retry publication before deciding',
      } as const;

      if (input.action === 'reject') {
        settle.run(JSON.stringify({
          ...proposal, status: 'rejected', rejectedAt: decidedAt, rejectedBy: userId, rejectionReason: input.rejectionReason,
        }), decidedAt, null, null, proposalId);
        return { proposalId, status: 'rejected' as const };
      }

      const resolution = input.action === 'resolve' ? input.resolution : undefined;
      const fingerprint = createHash('sha256').update(JSON.stringify([
        input.action, resolution?.action ?? '', resolution?.fingerprint ?? '',
        Object.entries(resolution?.replacementCanonicalNames ?? {}).sort(([left], [right]) => left.localeCompare(right)),
      ])).digest('hex');
      const accepted = { proposalId, status: 'approved' as const, entityId: proposal.entityId };
      if (proposal.status === 'approved') {
        return row.decided_at === decidedAt && row.decision_fingerprint === fingerprint ? accepted : already;
      }

      const updatedAt = new Date(decidedAt).toISOString();
      const date = updatedAt.slice(0, 10);
      const incoming: EntityRecord = {
        entityId: proposal.entityId, type: proposal.entityType, canonicalName: proposal.canonicalName,
        aliases: proposal.aliases, stance: proposal.stance, visibilityScope: proposal.visibilityScope, status: 'active',
        provenance: [
          ...proposal.provenance,
          { source: 'proposal', anchor: proposalId, note: 'Approved via Hub by ' + userId, date },
          { source: 'callback-thread', anchor: proposal.sourceThreadId, note: 'Entity proposal birth thread', date },
        ],
        updatedAt,
      };
      const context = { source: 'proposal-approval' as const, actorId: userId, proposalId, reason: proposal.rationale };
      const mutation = { incoming, resolution, context };
      try {
        await publishEntityMentions(db, mutation, () => {
          const entityIds = applyEntityMentionMutation(registry, mutation);
          if (db.memory) registry.refreshMentionsForEntities(entityIds);
          const proof = registry.proposalEffectProof(proposal.entityId, proposalId, userId);
          if (!proof) throw new Error('Entity approval effect receipt unavailable');
          const result = settle.run(JSON.stringify({
            ...proposal, status: 'approved', approvedAt: decidedAt, approvedBy: userId,
          }), decidedAt, fingerprint, proof, proposalId);
          if (result.changes !== 1) throw new Error('Entity proposal decision lost its pending row');
        }, assertCurrent, signal);
      } catch (error) {
        if (error instanceof EntityConflictStaleError) return {
          status: 409, error: 'entity_conflict_stale', message: error.message, conflict: error.conflict,
        } as const;
        if (error instanceof EntityConflictInvalidResolutionError) return {
          status: 422, error: 'entity_conflict_invalid_resolution', message: error.message, conflict: error.conflict,
        } as const;
        if (error instanceof EntitySurfaceConflictError) {
          const conflict = registry.inspectConflict(incoming, userId);
          return {
            status: 409, error: 'entity_surface_conflict', message: 'Entity registration conflicts with current workspace registry truth',
            incomingEntityId: error.incomingEntityId, conflictingEntityIds: conflict?.candidates.map(({ entityId }) => entityId) ?? [],
            conflictingSurfaces: conflict?.conflictingSurfaces ?? [], reason: conflict?.reason ?? error.reason, conflict,
          } as const;
        }
        return {
          status: 500,
          error: resolution ? 'Entity conflict resolution failed — proposal reverted to pending, retry later'
            : 'Entity registration failed — proposal reverted to pending, retry later',
        } as const;
      }
      return accepted;
    });
  }

  return {
    capture,
    decide,
    async importHistorical(dataPath: string) {
      const rows = await readC2EntityProposalExport(dataPath);
      if (!rows.length) return;
      await storage.runWrite(() => db.transaction(() => {
        const insertHistorical = db.prepare(`
          INSERT INTO memory_entity_proposals
          (id, owner_user_id, client_request_id, created_at, proposal_json, origin_json, decided_at, effect_proof)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const { proposal, clientRequestId, origin, decidedAt } of rows) {
          const { proposalId, ownerUserId, entityId, status, createdAt } = proposal;
          const existing = byId.get(proposalId);
          if (existing) {
            if (existing.owner_user_id !== ownerUserId)
              throw new Error('legacy_entity_proposal_target_owner_conflict');
            continue;
          }
          if (clientRequestId && byRequest.get(ownerUserId, clientRequestId))
            throw new Error('legacy_entity_proposal_target_request_conflict');
          insertHistorical.run(
            proposalId, ownerUserId, clientRequestId ?? null, createdAt, JSON.stringify(proposal),
            origin ? JSON.stringify(origin) : null, decidedAt,
            status === 'approved' ? registry.proposalEffectProof(entityId, proposalId, ownerUserId) : null,
          );
        }
      }).immediate());
    },
    async readApprovalRecords(input: MemoryApprovalReadInput, ownerUserId: string): Promise<MemoryApprovalRecordPage> {
      if (input.featureId !== 'F260') return { records: [], frontier: null, hasMore: false };
      let rows: Row[];
      let hasMore = false;
      if (input.kind === 'pending') {
        rows = pending.all(ownerUserId);
      } else if (input.kind === 'decision') {
        const row = byId.get(input.proposalId);
        rows = row?.owner_user_id === ownerUserId ? [row] : [];
      } else if (input.kind === 'settled') {
        rows = history.all(ownerUserId, input.limit ?? 100);
      } else {
        const before = input.before;
        rows = before
          ? historyBefore.all(ownerUserId, before.decidedAt, before.decidedAt, before.proposalId, before.proposalId, input.limit + 1)
          : history.all(ownerUserId, input.limit + 1);
        hasMore = rows.length > input.limit;
        if (hasMore) rows.pop();
      }
      const last = rows.at(-1);
      const frontier = input.kind === 'settled_page' && last?.decided_at != null
        ? { decidedAt: last.decided_at, proposalId: last.id } : null;
      return { records: rows.map((row) => ({ featureId: 'F260', proposal: read(row) })), frontier, hasMore };
    },
  };
}
