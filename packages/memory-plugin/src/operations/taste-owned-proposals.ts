import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  TASTE_DECISION_FIELDS,
  type MemoryApprovalReadInput,
  type MemoryApprovalRecordPage,
  type PublishedIndexProjection,
  type TasteCaptureRecord,
  type TasteProposalCaptureResult,
  type TasteProposalRecord,
  type TasteProposalCaptureInput,
  tasteCaptureRecordSchema,
  tasteProposalCaptureDispatchSchema,
  tasteProposalDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { ModulePluginHostShape, PluginActionHandler, PluginMessagingDraft } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { memorySqliteBinding } from '../sqlite-binding-path.js';
import type { TasteMemoryReader } from '../taste/TasteMemoryReader.js';
import { isTastePublicationIndeterminateError } from '../taste/TasteMemoryProjectionWriter.js';
import { sourcePathFromTasteAnchor, tasteSourceAnchor } from '../taste/taste-memory-identity.js';
import { historicalTasteFieldsSchema, readC2TasteProposalExport } from './taste-proposal-import.js';

const unavailable = { status: 503, error: 'Taste writer unavailable', code: 'taste_writer_unavailable' } as const;
const missing = { status: 404, error: 'Proposal not found' } as const;
const foreign = { status: 403, error: 'Proposal does not belong to the current user' } as const;
const changed = {
  status: 409,
  error: '品味提议内容已变化或尚未确认，请重读完整提议后再批准。',
  code: 'decision_changed',
} as const;
const originLost = {
  status: 409,
  error: '原来源已不可用或不属于审批人，不能发布这条品味。',
  code: 'origin_not_eligible',
} as const;
const conflict = { status: 409, error: 'Proposal status changed concurrently — retry approve' } as const;
const failed = (error: unknown) =>
  ({
    status: 500,
    error: 'Vignette write failed',
    detail: error instanceof Error ? error.message : String(error),
  }) as const;

type Row = {
  id: string;
  owner_user_id: string;
  capture_json: string;
  proposal_json: string;
  card_message_id: string | null;
  decided_at: number | null;
  rejection_reason: string | null;
  history_json: string | null;
};
type Actor = NonNullable<Parameters<PluginActionHandler>[1]> & { browserAuthority?: 'session' | 'confirmed' };
type OwnerContext = Parameters<PluginActionHandler>[2];
type Writer = (
  record: TasteProposalRecord,
  assertCurrent: () => Promise<void>,
) => Promise<{ status: 'written'; slug: string; path: string } | { status: 'write_conflict'; error: string }>;
type Origin = { kind: 'message'; threadId: string; messageId: string };

function historyOf(row: Row) {
  return row.history_json ? historicalTasteFieldsSchema.parse(JSON.parse(row.history_json)) : undefined;
}

function snapshotOf(proposal: TasteCaptureRecord, row: Row) {
  const legacy = historyOf(row);
  if (legacy?.publication?.state === 'anchored') {
    const fields = legacy.fields;
    const digest = createHash('sha256')
      .update(JSON.stringify(TASTE_DECISION_FIELDS.map((field) => [field, fields[field]])))
      .digest('hex');
    return { proposalId: proposal.id, ownerUserId: proposal.userId, fields, digest, envelope: legacy.publication.envelope };
  }
  const cardMessageId = row.card_message_id;
  if (proposal.publicationState !== 'anchored' || !cardMessageId || !proposal.sourceMessageId) return null;
  const originRef: Origin = { kind: 'message', threadId: proposal.threadId, messageId: proposal.sourceMessageId };
  const approvalCardRef = { threadId: proposal.threadId, messageId: cardMessageId };
  const envelope = {
    canonicalProposalId: proposal.id,
    sourceFeatureId: 'F221' as const,
    ownerUserId: proposal.userId,
    requesterCatId: proposal.catId,
    originRef,
    approvalCardRef,
    createdAt: proposal.createdAt,
  };
  const fields = {
    id: proposal.id,
    userId: proposal.userId,
    catId: proposal.catId,
    threadId: proposal.threadId,
    sourceMessageId: proposal.sourceMessageId,
    scene: proposal.scene,
    quote: proposal.quote,
    resolvedQuotes: proposal.resolvedQuotes ? JSON.stringify(proposal.resolvedQuotes) : '',
    takeaway: proposal.takeaway ?? '',
    tags: JSON.stringify(proposal.tags),
    dimension: proposal.dimension,
    privacy: proposal.privacy,
    createdAt: String(proposal.createdAt),
    approvalOriginRef: JSON.stringify(originRef),
    correctionTarget: proposal.correctionTarget ? JSON.stringify(proposal.correctionTarget) : '',
    publication: JSON.stringify({ state: 'anchored', envelope }),
  };
  const digest = createHash('sha256')
    .update(JSON.stringify(TASTE_DECISION_FIELDS.map((field) => [field, fields[field]])))
    .digest('hex');
  return { proposalId: proposal.id, ownerUserId: proposal.userId, fields, digest, envelope };
}

const labels: Readonly<Record<TasteCaptureRecord['dimension'], string>> = {
  'relationship-stance': '关系立场',
  'cognitive-honesty': '认知诚实',
  'architecture-aesthetics': '架构美学',
  'visual-quality': '视觉品质',
  'authentic-expression': '真实表达',
  'system-philosophy': '系统哲学',
  'creative-craft': '创作工艺',
};

function cardDraft(proposal: TasteCaptureRecord): PluginMessagingDraft {
  const { id, scene, quote, resolvedQuotes, takeaway, tags, dimension, privacy, catId, correctionTarget } = proposal;
  const title = correctionTarget ? '提议更正品味记忆' : '提议捕捉品味信号';
  const cardId = 'taste-proposal-' + id;
  const literal = (value: string) => {
    const fence = String.fromCharCode(96).repeat(
      Math.max(3, ...Array.from(value.matchAll(/\x60+/g), ([run]) => run.length + 1)),
    );
    return fence + 'text\n' + value + '\n' + fence;
  };
  const bodyMarkdown = [
    ...(correctionTarget
      ? [
          '**更正原因：** ' + correctionTarget.reason,
          '',
          '**建议改动：**\n' + literal(JSON.stringify(correctionTarget.suggestedPatch)),
          '',
        ]
      : []),
    ...(takeaway ? ['**猫的判断（假设）：**\n' + literal(takeaway), ''] : []),
    '**场景：**\n' + literal(scene),
    '',
    '**原话：**',
    ...(resolvedQuotes ?? [quote]).map(literal),
  ].join('\n');
  return {
    idempotencyKey: 'approval:F221:' + id,
    payload: {
      provenance: { epistemicStatus: 'inference' },
      elements: [
        { elementId: 'title-' + id, kind: 'text', payload: { text: title } },
        {
          elementId: cardId,
          kind: 'rich_block',
          payload: {
            id: cardId,
            kind: 'card',
            v: 1,
            title,
            bodyMarkdown,
            tone: 'info',
            fields: [
              { label: '维度', value: labels[dimension] },
              { label: '标签', value: tags.join(', ') },
              { label: '隐私', value: privacy === 'sensitive' ? '敏感' : '私有家仓内共享（不对互联网公开）' },
              { label: '捕捉猫', value: catId },
              ...(correctionTarget ? [{ label: '动作', value: '更正已有记忆' }] : []),
            ],
            meta: { approval: { producerId: 'F221', canonicalProposalId: id } },
          },
        },
      ],
    },
  };
}

function captureFields(input: Exclude<TasteProposalCaptureInput, { target: unknown }>, sourceMessageId?: string) {
  const { sourceMessageId: _supplied, ...fields } = input;
  return { ...fields, sourceMessageId };
}

export async function openWorkerTasteProposals(
  host: Pick<ModulePluginHostShape, 'dataPath' | 'messaging'>,
  options: {
    write?: Writer;
    reader?: Pick<TasteMemoryReader, 'read'>;
    getIndexProjection?: () => PublishedIndexProjection | undefined;
    now?: () => number;
  },
) {
  const legacyRows = await readC2TasteProposalExport(host.dataPath);
  await mkdir(host.dataPath, { recursive: true });
  const db = new Database(join(host.dataPath, 'taste-proposals.sqlite'), { nativeBinding: memorySqliteBinding() });
  db.pragma('journal_mode = WAL');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS taste_proposals (
          id TEXT PRIMARY KEY,
          owner_user_id TEXT NOT NULL,
          client_request_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          capture_json TEXT NOT NULL,
          proposal_json TEXT NOT NULL,
          card_message_id TEXT,
          decided_at INTEGER,
          rejection_reason TEXT,
          history_json TEXT,
          UNIQUE(owner_user_id, client_request_id)
        );
        CREATE INDEX IF NOT EXISTS taste_proposals_by_owner ON taste_proposals(owner_user_id, created_at DESC, id DESC);
      `);
      // Existing installations keep their rows and add only the optional historical byte projection.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('taste_proposals') WHERE name='history_json'").get()) {
        db.exec('ALTER TABLE taste_proposals ADD COLUMN history_json TEXT');
      }
      if (!legacyRows.length) return;
      const importedById = db.prepare<[string], Pick<Row, 'owner_user_id'>>(
        'SELECT owner_user_id FROM taste_proposals WHERE id=?',
      );
      const importedByRequest = db.prepare<[string, string]>(
        'SELECT 1 FROM taste_proposals WHERE owner_user_id=? AND client_request_id=?',
      );
      const importRow = db.prepare(
        'INSERT INTO taste_proposals (id,owner_user_id,client_request_id,created_at,capture_json,proposal_json,card_message_id,decided_at,rejection_reason,history_json) VALUES (?,?,?,?,?,?,?,?,?,?)',
      );
      for (const old of legacyRows) {
        const p = old.proposal;
        const prior = importedById.get(p.id);
        if (prior) {
          if (prior.owner_user_id !== p.userId) throw new Error('legacy_taste_proposal_target_owner_conflict');
          continue;
        }
        const clientRequestId = old.clientRequestId ?? 'unkeyed-legacy-' + randomUUID();
        if (importedByRequest.get(p.userId, clientRequestId)) throw new Error('legacy_taste_proposal_target_request_conflict');
        importRow.run(
          p.id,
          p.userId,
          clientRequestId,
          p.createdAt,
          old.captureJson,
          JSON.stringify(p),
          old.cardMessageId,
          old.decidedAt,
          old.rejectionReason,
          JSON.stringify(old.history),
        );
      }
    }).immediate();
  } catch (error) {
    db.close();
    throw error;
  }
  const byRequest = db.prepare<[string, string], Row>(
    'SELECT * FROM taste_proposals WHERE owner_user_id=? AND client_request_id=?',
  );
  const byId = db.prepare<[string], Row>('SELECT * FROM taste_proposals WHERE id=?');
  const correctionRows = db.prepare<[string, string], Row>(
    "SELECT * FROM taste_proposals WHERE owner_user_id=? AND decided_at IS NULL AND json_extract(proposal_json,'$.correctionTarget.sourceAnchor')=? ORDER BY created_at DESC, id DESC LIMIT 100",
  );
  const pendingByOwner = db.prepare<[string], Row>(
    "SELECT * FROM taste_proposals WHERE owner_user_id=? AND decided_at IS NULL AND json_extract(proposal_json,'$.publicationState') IN ('anchored','legacy_unanchored') ORDER BY created_at DESC, id DESC",
  );
  const settledByOwner = db.prepare<[string, number], Row>(
    'SELECT * FROM taste_proposals WHERE owner_user_id=? AND decided_at IS NOT NULL ORDER BY decided_at DESC, id DESC LIMIT ?',
  );
  const settledBefore = db.prepare<[string, number, number, string | null, number], Row>(
    'SELECT * FROM taste_proposals WHERE owner_user_id=? AND (decided_at < ? OR (decided_at = ? AND id < ?)) ORDER BY decided_at DESC, id DESC LIMIT ?',
  );
  const insert = db.prepare(
    'INSERT INTO taste_proposals (id,owner_user_id,client_request_id,created_at,capture_json,proposal_json) VALUES (?,?,?,?,?,?)',
  );
  const save = db.prepare('UPDATE taste_proposals SET proposal_json=? WHERE id=?');
  const anchor = db.prepare(
    'UPDATE taste_proposals SET proposal_json=?,card_message_id=? WHERE id=? AND card_message_id IS NULL',
  );
  const settle = db.prepare('UPDATE taste_proposals SET proposal_json=?,decided_at=?,rejection_reason=? WHERE id=?');
  const now = options.now ?? Date.now;
  let closed = false;
  let tail = Promise.resolve();
  function write<T>(work: () => Promise<T>) {
    if (closed) throw new Error('Taste proposal aggregate closed');
    const result = tail.then(work);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function currentOrigin(actor: { userId: string; threadId: string }, id: string | undefined) {
    if (!id) return false;
    const message = await host.messaging.get(id);
    return message?.userId === actor.userId && message.threadId === actor.threadId;
  }

  async function capture(value: unknown, actor: Actor): Promise<TasteProposalCaptureResult> {
    if (actor.catId === 'user') return { statusCode: 403, error: 'invalid_action' };
    const { input } = tasteProposalCaptureDispatchSchema.parse(value);
    const origin = actor.originTriggerMessageId;
    if (!origin) return { statusCode: 400, error: 'Exact source message is required for an approval proposal' };
    const { userId, catId, threadId } = actor;
    if (!(await currentOrigin(actor, origin))) return { statusCode: 409, error: 'origin_not_eligible' };
    await actor.assertCurrent();
    const existing = byRequest.get(userId, input.clientRequestId);
    let record: TasteCaptureRecord;
    if (existing) {
      record = tasteCaptureRecordSchema.parse(JSON.parse(existing.proposal_json));
      if (record.catId === catId && record.threadId !== threadId && record.publicationState === 'staged') {
        return {
          statusCode: 409,
          error: 'Staged proposal recovery must run in its original thread',
          status: 'origin_thread_required',
          sourceThreadId: record.threadId,
        };
      }
      const normalized =
        'target' in input ? input : captureFields(input, input.sourceMessageId ?? record.sourceMessageId);
      if (
        record.catId !== catId ||
        record.threadId !== threadId ||
        existing.capture_json !== JSON.stringify(normalized)
      )
        return { statusCode: 409, error: 'client_request_conflict' };
      const history = historyOf(existing);
      if (!(await currentOrigin(record, history ? history.originMessageId : record.sourceMessageId)))
        return { statusCode: 409, error: 'origin_not_eligible' };
      if (record.publicationState === 'anchored' || record.publicationState === 'legacy_unanchored')
        return { proposalId: record.id, status: record.status, deduped: true };
      if (record.publicationState === 'tombstoned') return { statusCode: 409, error: 'client_request_conflict' };
    } else {
      if (!('target' in input) && input.sourceMessageId !== undefined && input.sourceMessageId !== origin)
        return { statusCode: 400, error: 'sourceMessageId must match the authenticated invocation origin' };
      const normalized = 'target' in input ? input : captureFields(input, origin);
      const base = {
        id: 'proposal_' + randomUUID(),
        userId,
        catId,
        threadId,
        sourceMessageId: origin,
        createdAt: now(),
        status: 'pending' as const,
        publicationState: 'staged' as const,
      };
      if ('target' in normalized) {
        const target = normalized.target;
        const sourcePath = sourcePathFromTasteAnchor(target.sourceAnchor);
        if (!sourcePath) return { statusCode: 400, error: 'Invalid Taste correction target' };
        if (!options.reader) return { statusCode: 503, error: 'Taste source unavailable' };
        const memory = await options.reader.read({
          ownerUserId: userId,
          sourcePath,
          revision: target.expectedRevision,
        });
        if (!memory)
          return { statusCode: 409, error: 'Taste source changed or is unavailable', code: 'stale_revision' };
        const patch = target.suggestedPatch;
        const dimension = patch.dimension ?? memory.payload.dimension;
        if (!dimension)
          return { statusCode: 409, error: 'Taste source has no reviewable dimension', code: 'not_available' };
        const resolvedQuotes = [...(patch.quotes ?? memory.payload.quotes)];
        record = {
          ...base,
          scene: patch.scene ?? memory.payload.scene,
          quote: resolvedQuotes[0] ?? '',
          resolvedQuotes,
          takeaway: patch.takeaway === null ? undefined : (patch.takeaway ?? memory.payload.takeaway),
          tags: patch.tags ?? memory.payload.tags,
          dimension,
          privacy: memory.visibility === 'private' ? 'sensitive' : 'public',
          correctionTarget: target,
        };
      } else {
        const { clientRequestId: _request, sourceMessageId: _supplied, ...fields } = normalized;
        record = { ...base, ...fields };
      }
      await actor.assertCurrent();
      insert.run(
        record.id,
        userId,
        input.clientRequestId,
        record.createdAt,
        JSON.stringify(normalized),
        JSON.stringify(record),
      );
    }
    await actor.assertCurrent();
    const draft = cardDraft(record);
    // The generic send's permanent Message index recovers the same receipt after acknowledgement loss.
    const card = await host.messaging.send({ ...draft, threadId });
    await actor.assertCurrent();
    anchor.run(JSON.stringify({ ...record, publicationState: 'anchored' }), card.messageId, record.id);
    return { proposalId: record.id, status: record.status, ...(existing ? { recovered: true } : {}) };
  }

  async function decide(value: unknown, actor: Actor | undefined, ownerContext: OwnerContext) {
    const command = tasteProposalDispatchSchema.parse(value);
    if (actor && (actor.catId !== 'user' || (ownerContext && ownerContext.userId !== actor.userId))) return foreign;
    const userId = ownerContext?.userId ?? actor?.userId;
    const assertCurrent = ownerContext?.assertCurrent ?? actor?.assertCurrent;
    if (!userId || !assertCurrent) return foreign;
    await assertCurrent();
    if (closed && command.operation !== 'taste.proposal.decide') return unavailable;
    const row = byId.get(command.input.proposalId);
    if (!row) return missing;
    if (row.owner_user_id !== userId) return foreign;
    let proposal = tasteCaptureRecordSchema.parse(JSON.parse(row.proposal_json));
    const confirmedBrowser =
      actor?.browserAuthority === 'confirmed' || (ownerContext?.kind === 'owner-operation' && ownerContext.confirmed === true);
    if (!ownerContext && !actor?.browserAuthority) {
      if (proposal.correctionTarget) return { status: 401, error: 'Session required' } as const;
      if (command.operation === 'taste.proposal.decide' && proposal.privacy === 'public')
        return { status: 401, error: 'Identity required' } as const;
    }
    if (command.operation === 'taste.proposal.get') return { proposalId: proposal.id, status: proposal.status };
    const history = historyOf(row);
    const originMessageId = history ? history.originMessageId : proposal.sourceMessageId;
    const snapshot = snapshotOf(proposal, row);
    if (command.operation === 'taste.proposal.preview') {
      if (proposal.status === 'pending' && snapshot) {
        const { envelope: _envelope, ...preview } = snapshot;
        return preview;
      }
      return {
        status: 409,
        error: 'Proposal is not an anchored pending decision',
        code: 'candidate_unavailable',
      } as const;
    }
    if ((proposal.correctionTarget || proposal.privacy === 'public') && !confirmedBrowser)
      return { status: 403, error: 'Browser owner action required' } as const;
    if (proposal.publicationState === 'staged' || proposal.publicationState === 'tombstoned')
      return {
        status: 409,
        code: 'APPROVAL_PUBLICATION_NOT_ANCHORED',
        error:
          'Approval publication ' +
          proposal.id +
          ' is ' +
          proposal.publicationState +
          '; retry publication before deciding',
      } as const;
    const decision = command.input;
    const { id: proposalId } = proposal;
    if (decision.action === 'reject') {
      if (proposal.status !== 'pending')
        return { status: 409, error: 'Proposal is not in pending state', proposalStatus: proposal.status } as const;
      settle.run(
        JSON.stringify({ ...proposal, status: 'rejected' }),
        decision.decidedAt,
        decision.rejectionReason ?? 'No reason provided',
        proposalId,
      );
      return { proposalId, status: 'rejected' as const };
    }
    const approved = (recovered: boolean) => {
      const publicIndexProjection = proposal.privacy === 'public';
      const indexProjection = publicIndexProjection ? options.getIndexProjection?.() : undefined;
      return {
        proposalId,
        status: 'approved' as const,
        vignettePath: proposal.vignettePath,
        recovered,
        publicIndexProjection,
        ...(indexProjection ? { indexProjection } : {}),
      };
    };
    if (proposal.status === 'approved') return approved(false);
    if (proposal.status === 'rejected')
      return { status: 409, error: 'Proposal already rejected', proposalStatus: 'rejected' } as const;
    if (!options.write) return unavailable;
    if (decision.decisionDigest && decision.decisionDigest !== snapshot?.digest) return changed;
    if (proposal.privacy === 'public') {
      if (
        !snapshot ||
        decision.decisionDigest !== snapshot.digest ||
        (proposal.decisionDigest && proposal.decisionDigest !== snapshot.digest)
      )
        return changed;
      if (!(await currentOrigin(proposal, originMessageId))) return originLost;
    }
    const recovered = proposal.status === 'approving';
    if (recovered && proposal.approvedBy !== userId) return conflict;
    await assertCurrent();
    proposal = {
      ...proposal,
      status: 'approving',
      approvedBy: userId,
      ...(decision.decisionDigest ? { decisionDigest: decision.decisionDigest } : {}),
      ...(history && recovered && proposal.privacy === 'public' && !proposal.decisionDigest
        ? { legacyPublicationRecovery: true as const } : {}),
    };
    save.run(JSON.stringify(proposal), proposalId);
    if (Boolean(proposal.vignetteSlug) !== Boolean(proposal.vignettePath))
      return failed('Taste write checkpoint is incomplete; refusing to guess durable output');
    if (!proposal.vignetteSlug || !proposal.vignettePath) {
      const rollback = () => {
        const { approvedBy: _owner, decisionDigest: _digest, ...pending } = proposal;
        save.run(JSON.stringify({ ...pending, status: 'pending' }), proposalId);
      };
      const { sourceMessageId: _origin, ...effect } = proposal;
      const assertWriteCurrent = async () => {
        if (proposal.privacy === 'public' && !(await currentOrigin(proposal, originMessageId)))
          throw new Error('origin_not_eligible');
        await assertCurrent();
      };
      let result: Awaited<ReturnType<Writer>>;
      try {
        await assertWriteCurrent();
        result = await options.write(effect, assertWriteCurrent);
      } catch (error) {
        if (!isTastePublicationIndeterminateError(error)) rollback();
        return failed(error);
      }
      if (result.status === 'write_conflict') {
        rollback();
        return { status: 409, error: result.error } as const;
      }
      // Commit the effect receipt before any further await or owner response.
      proposal = { ...proposal, vignetteSlug: result.slug, vignettePath: result.path };
      save.run(JSON.stringify(proposal), proposalId);
      await assertCurrent();
    }
    settle.run(JSON.stringify({ ...proposal, status: 'approved' }), decision.decidedAt, null, proposalId);
    return approved(recovered);
  }

  const dispatch: PluginActionHandler = (value, actor, ownerContext) => {
    const operation = (value as { operation?: unknown } | null)?.operation;
    if (operation === 'taste.propose') {
      if (!actor) return { statusCode: 403, error: 'invalid_action' };
      return write(() => capture(value, actor));
    }
    const apply = () => decide(value, actor, ownerContext);
    if (operation === 'taste.proposal.decide') return write(apply);
    if (closed) return unavailable;
    return apply();
  };
  return {
    dispatch,
    browse: {
      approved(ownerUserId: string, { proposalId, sourcePath }: { proposalId: string; sourcePath: string }) {
        const row = byId.get(proposalId);
        if (row?.owner_user_id !== ownerUserId) return null;
        const proposal = tasteCaptureRecordSchema.parse(JSON.parse(row.proposal_json));
        if (proposal.status !== 'approved' || proposal.vignettePath?.replaceAll('\\', '/') !== sourcePath) return null;
        return {
          threadId: proposal.threadId,
          sourceMessageId: proposal.sourceMessageId,
          cardMessageId: proposal.publicationState === 'anchored' ? row.card_message_id : null,
          createdAt: proposal.createdAt,
          approvedAt: row.decided_at,
        };
      },
      corrections(ownerUserId: string, sourcePath: string) {
        return correctionRows.all(ownerUserId, tasteSourceAnchor(sourcePath)).flatMap((row) => {
          const proposal = tasteCaptureRecordSchema.parse(JSON.parse(row.proposal_json));
          if (!proposal.correctionTarget || (proposal.status !== 'pending' && proposal.status !== 'approving')) return [];
          return [{
            proposalId: proposal.id,
            status: proposal.status,
            sourceCatId: proposal.catId,
            sourceThreadId: proposal.threadId,
            createdAt: proposal.createdAt,
            expectedRevision: proposal.correctionTarget.expectedRevision,
            reason: proposal.correctionTarget.reason,
            suggestedPatch: proposal.correctionTarget.suggestedPatch,
          }];
        });
      },
    },
    async readApprovalRecords(input: MemoryApprovalReadInput, ownerUserId: string): Promise<MemoryApprovalRecordPage> {
      if (closed) throw new Error('Taste proposal aggregate closed');
      if (input.featureId !== 'F221') return { records: [], frontier: null, hasMore: false };

      let rows: Row[];
      let hasMore = false;
      if (input.kind === 'pending') {
        rows = pendingByOwner.all(ownerUserId);
      } else if (input.kind === 'decision') {
        const row = byId.get(input.proposalId);
        rows = row?.owner_user_id === ownerUserId ? [row] : [];
      } else if (input.kind === 'settled') {
        rows = settledByOwner.all(ownerUserId, input.limit ?? 50);
      } else {
        const before = input.before;
        rows = before
          ? settledBefore.all(ownerUserId, before.decidedAt, before.decidedAt, before.proposalId, input.limit + 1)
          : settledByOwner.all(ownerUserId, input.limit + 1);
        hasMore = rows.length > input.limit;
        if (hasMore) rows.pop();
      }
      const last = rows.at(-1);
      const frontier =
        input.kind === 'settled_page' && last?.decided_at != null
          ? { decidedAt: last.decided_at, proposalId: last.id }
          : null;
      const records = rows.map((row) => {
        const record = tasteCaptureRecordSchema.parse(JSON.parse(row.proposal_json));
        const history = historyOf(row);
        const snapshot = snapshotOf(record, row);
        const original = history?.publication?.state === record.publicationState ? history?.publication : undefined;
        const { publicationState, decisionDigest: _digest, legacyPublicationRecovery: _legacy, ...proposal } = record;
        return {
          featureId: 'F221' as const,
          proposal: {
            ...proposal,
            ...(original ? { publication: original } : snapshot
              ? { publication: { state: 'anchored' as const, envelope: snapshot.envelope } }
              : publicationState === 'staged'
                ? { publication: { state: 'staged' as const, stagedAt: record.createdAt } }
                : {}),
            ...(record.status === 'approved' && row.decided_at != null ? { approvedAt: row.decided_at } : {}),
            ...(record.status === 'rejected' && row.decided_at != null
              ? {
                  rejectedAt: row.decided_at,
                  rejectedBy: history ? history.rejectedBy : record.userId,
                  rejectionReason: row.rejection_reason ?? undefined,
                }
              : {}),
          },
          snapshotFields: snapshot?.fields,
        };
      });
      return { records, hasMore, frontier };
    },
    async close() {
      closed = true;
      await tail;
      db.close();
    },
  };
}
