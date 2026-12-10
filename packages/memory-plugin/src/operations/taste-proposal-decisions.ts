import { createHash } from 'node:crypto';
import {
  type MemoryTasteProposalPort,
  type TasteDecisionSnapshot,
  type TasteProposalJournalRequest,
  type TasteProposalRecord,
  TASTE_DECISION_FIELDS,
  tasteProposalDispatchSchema,
  tasteProposalReadResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryHostPorts } from '../host-port.js';
import { isTastePublicationIndeterminateError } from '../taste/TasteMemoryProjectionWriter.js';

type TasteProposalEffect =
  | { status: 'written'; slug: string; path: string }
  | { status: 'write_conflict'; error: string };

const missing = { status: 404, error: 'Proposal not found' } as const;
const foreign = { status: 403, error: 'Proposal does not belong to the current user' } as const;
const changed = { status: 409, error: '品味提议内容已变化或尚未确认，请重读完整提议后再批准。', code: 'decision_changed' } as const;
const originUnavailable = { status: 409, error: '原来源已不可用或不属于审批人，不能发布这条品味。', code: 'origin_not_eligible' } as const;
const conflict = { status: 409, error: 'Proposal status changed concurrently — retry approve' } as const;
const providerUnavailable = { status: 503, error: 'Taste writer unavailable', code: 'taste_writer_unavailable' } as const;
const writeFailed = (detail: string) => ({ status: 500, error: 'Vignette write failed', detail } as const);

function snapshot(proposal: TasteProposalRecord, fields: TasteDecisionSnapshot['fields'] | undefined): TasteDecisionSnapshot | null {
  if (proposal.publicationState !== 'anchored' || !fields || fields.id !== proposal.id || fields.userId !== proposal.userId)
    return null;
  const digest = createHash('sha256').update(JSON.stringify(TASTE_DECISION_FIELDS.map((name) => [name, fields[name]]))).digest('hex');
  return { proposalId: proposal.id, ownerUserId: proposal.userId, fields, digest };
}

export function createTasteProposalDispatch(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  store: MemoryTasteProposalPort,
  write?: (proposal: TasteProposalRecord) => Promise<TasteProposalEffect>,
) {
  // The existing Taste repository permits one publication/checkpoint pair at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const read = async (proposalId: string) => tasteProposalReadResultSchema.parse(await store.readTasteProposal({ proposalId }));
  const approved = (proposal: TasteProposalRecord, recovered: boolean) => ({
    proposalId: proposal.id, status: 'approved' as const, vignettePath: proposal.vignettePath,
    recovered, publicIndexProjection: proposal.privacy === 'public',
  });

  return async (value: unknown) => {
    const request = tasteProposalDispatchSchema.parse(value);
    const { input } = request;
    const { userId, viewer } = await source.caller();
    if (viewer.type !== 'user') return foreign;
    await source.assertCurrent();
    const { proposalId } = input;
    if (request.operation !== 'taste.proposal.decide') {
      const record = await read(proposalId);
      await source.assertCurrent();
      if (record.status !== 'owned') return record.status === 'missing' ? missing : foreign;
      const { proposal } = record;
      if (proposal.userId !== userId || proposal.id !== proposalId) return foreign;
      if (request.operation === 'taste.proposal.get') return { proposalId, status: proposal.status };
      const candidate = proposal.status === 'pending' ? snapshot(proposal, record.snapshotFields) : null;
      return candidate ?? { status: 409, error: 'Proposal is not an anchored pending decision', code: 'candidate_unavailable' };
    }
    const decision = request.input;
    const scope = { proposalId, decidedAt: decision.decidedAt };
    const change = async (command: TasteProposalJournalRequest) => {
      await source.assertCurrent();
      const result = await store.changeTasteProposal(command);
      await source.assertCurrent();
      return result?.id === proposalId && result.userId === userId ? result : null;
    };
    const current = tail.then(async () => {
      await source.assertCurrent();
      const record = await read(proposalId);
      if (record.status !== 'owned') return record.status === 'missing' ? missing : foreign;
      let proposal = record.proposal;
      if (proposal.userId !== userId || proposal.id !== proposalId) return foreign;
      if (proposal.publicationState === 'staged' || proposal.publicationState === 'tombstoned') {
        return { status: 409, code: 'APPROVAL_PUBLICATION_NOT_ANCHORED',
          error: 'Approval publication ' + proposalId + ' is ' + proposal.publicationState + '; retry publication before deciding' } as const;
      }
      if (decision.action === 'reject') {
        const rejected = await change({ ...scope, action: 'reject',
          rejectionReason: decision.rejectionReason ?? 'No reason provided' });
        return rejected?.status === 'rejected' ? { proposalId, status: 'rejected' as const } :
          { status: 409, error: 'Proposal is not in pending state', proposalStatus: proposal.status } as const;
      }
      if (proposal.status === 'approved') return approved(proposal, false);
      if (proposal.status === 'rejected') return { status: 409, error: 'Proposal already rejected', proposalStatus: 'rejected' } as const;
      if (!write) return providerUnavailable;

      const expected = decision.decisionDigest || proposal.privacy === 'public' ? snapshot(proposal, record.snapshotFields) : null;
      if (decision.decisionDigest && expected?.digest !== decision.decisionDigest) return changed;
      if (proposal.privacy === 'public') {
        if (!expected || decision.decisionDigest !== expected.digest ||
          (proposal.decisionDigest && proposal.decisionDigest !== expected.digest)) return changed;
        if (!(await store.tasteOriginCurrent({ proposalId }))) return originUnavailable;
      }

      const recovered = proposal.status === 'approving';
      if (!recovered || proposal.privacy === 'public') {
        const claimed = recovered && expected
          ? await change({ ...scope, action: 'record_proof', expected })
          : await change({ ...scope, action: 'claim', ...(expected ? { expected } : {}) });
        if (claimed?.status !== 'approving') return recovered ? changed : conflict;
        proposal = claimed;
      }
      if (proposal.privacy === 'public') {
        const latest = await read(proposalId);
        if (latest.status !== 'owned' || !proposal.decisionDigest ||
          latest.proposal.approvedBy !== latest.proposal.userId ||
          latest.proposal.decisionDigest !== proposal.decisionDigest ||
          snapshot(latest.proposal, latest.snapshotFields)?.digest !== proposal.decisionDigest) return changed;
        if (!(await store.tasteOriginCurrent({ proposalId }))) return originUnavailable;
      }

      if (Boolean(proposal.vignetteSlug) !== Boolean(proposal.vignettePath))
        return writeFailed('Taste write checkpoint is incomplete; refusing to guess durable output');
      if (!proposal.vignetteSlug || !proposal.vignettePath) {
        let result: TasteProposalEffect;
        try {
          await source.assertCurrent();
          result = await write(proposal);
        } catch (error) {
          if (!isTastePublicationIndeterminateError(error)) await change({ ...scope, action: 'rollback' }).catch(() => null);
          return writeFailed(error instanceof Error ? error.message : String(error));
        }
        if (result.status === 'write_conflict') {
          await change({ ...scope, action: 'rollback' });
          return { status: 409, error: result.error } as const;
        }
        const saved = await change({ ...scope, action: 'checkpoint', vignetteSlug: result.slug, vignettePath: result.path })
          .catch((error: unknown) => writeFailed(error instanceof Error ? error.message : String(error)));
        if (!saved) return { status: 409, error: 'Taste proposal changed after its vignette was committed' } as const;
        if ('error' in saved) return saved;
        proposal = saved;
      }
      if (!proposal.vignetteSlug || !proposal.vignettePath) return writeFailed('Taste write checkpoint is missing');
      const terminal = await change({ ...scope, action: 'finalize', vignetteSlug: proposal.vignetteSlug, vignettePath: proposal.vignettePath })
        .catch((error: unknown) => writeFailed(error instanceof Error ? error.message : String(error)));
      if (!terminal) return conflict;
      if ('error' in terminal) return terminal;
      return terminal.status === 'approved' ? approved(terminal, recovered) : conflict;
    });
    tail = current.then(() => {}, () => {});
    return current;
  };
}
