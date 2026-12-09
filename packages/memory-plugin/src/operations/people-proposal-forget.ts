import { createHash } from 'node:crypto';
import {
  type CaptureCandidateId,
  type MemoryPeopleProposalForgetReadStore,
  type MemoryPeopleProposalForgetWriteStore,
  type PeopleProposalForgetFinish,
  type PeopleProposalForgetWriteResult,
  type PeopleProposalForgetPreview,
  buildHumanDispositionLedgerReceipt,
  captureCandidateIdSchema,
  deferredPersonMemoryReceiptIdSchema,
  deferredPersonMemoryReceiptSchema,
  humanDispositionFeedbackInputSchema,
  humanDispositionLedgerEntrySchema,
  peopleProposalForgetInspectSchema,
  peopleProposalForgetDispatchSchema,
  peopleProposalForgetWriteResultSchema,
  peopleProposalForgetBeginResultSchema,
  personMemoryDeletionReceiptSchema,
  personIdSchema,
  personMemorySuppressionTokenSchema,
  writeOpportunityLineageV1Schema,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import {
  parseProposalDispositionDecisionReceiptLocator,
  parseProposalDispositionLineageBinding,
  parseProposalDispositionLineageHandleLocator,
} from '../people/person-memory-disposition-records.js';
import { PersonMemoryKeys } from '../people/person-memory-keys.js';

const limit = 32;
const candidateSchema = z.object({
  candidateId: captureCandidateIdSchema,
  ownerUserId: z.string(),
  state: z.string(),
  publication: z.object({ state: z.string() }).optional(),
  replacesProposalId: captureCandidateIdSchema.optional(),
  replacedByProposalId: captureCandidateIdSchema.optional(),
  targetPersonId: personIdSchema.optional(),
  deltaFingerprint: z.string().optional(),
  materializedPersonId: personIdSchema.optional(),
  approval: z.object({ approvedDraftIds: z.string().array() }).optional(),
  latestHumanDisposition: humanDispositionFeedbackInputSchema.optional(),
  humanDispositionLedgerEntry: humanDispositionLedgerEntrySchema.optional(),
  dispositionLineageBindingKey: z.string().trim().min(1).optional(),
  deferredReceiptId: deferredPersonMemoryReceiptIdSchema.optional(),
  writeOpportunityLineage: writeOpportunityLineageV1Schema.optional(),
});
type Snapshot = { raw: string; candidate: z.infer<typeof candidateSchema> };
type ForgetRead = Pick<MemoryPeopleProposalForgetReadStore, 'readProposalForgetValue' | 'readProposalForgetDisposition'>;

function lineageBarrier({ candidate }: Snapshot) {
  if (candidate.publication && !['anchored', 'legacy_unanchored'].includes(candidate.publication.state))
    return 'conflict';
  if (
    candidate.materializedPersonId ||
    candidate.targetPersonId ||
    (candidate.approval?.approvedDraftIds.length ?? 0) > 0
  )
    return 'person_bound';
  return null;
}

async function validateDisposition(
  read: ForgetRead,
  ownerUserId: string,
  lineage: readonly Snapshot[],
): Promise<PeopleProposalForgetFinish['disposition']> {
  const root = lineage[0].candidate;
  const terminal = lineage.at(-1)!.candidate;
  const members = lineage.filter(({ candidate }) => candidate.dispositionLineageBindingKey !== undefined);
  if (!members.length) {
    if (lineage.some(({ candidate }) => candidate.humanDispositionLedgerEntry !== undefined))
      throw new Error('F276 proposal forget ledger entry has no binding');
    return;
  }
  if (members.length !== 1 || members[0].candidate !== terminal)
    throw new Error('F276 proposal forget binding is outside terminal candidate');

  const bindingKey = PersonMemoryKeys.dispositionLineageBinding(ownerUserId, root.candidateId);
  const entry = terminal.humanDispositionLedgerEntry;
  if (terminal.dispositionLineageBindingKey !== bindingKey || !entry || entry.episode.ownerUserId !== ownerUserId)
    throw new Error('F276 proposal forget disposition pair is incomplete');
  const bindingRaw = await read.readProposalForgetValue({ family: 'dispositionBinding', id: root.candidateId });
  const binding = parseProposalDispositionLineageBinding(bindingRaw);
  if (
    !bindingRaw ||
    !binding ||
    binding.ownerUserId !== ownerUserId ||
    binding.rootCandidateId !== root.candidateId ||
    binding.currentCandidateId !== terminal.candidateId
  )
    throw new Error('F276 proposal forget binding is malformed');

  const receipt = buildHumanDispositionLedgerReceipt(entry);
  const lineageRaw = await read.readProposalForgetValue({
    family: 'dispositionLineageLocator',
    id: binding.opaqueLineageHandle,
  });
  const locator = parseProposalDispositionLineageHandleLocator(lineageRaw);
  if (
    !lineageRaw ||
    !locator ||
    locator.bindingKey !== bindingKey ||
    locator.rootCandidateId !== binding.rootCandidateId
  )
    throw new Error('F276 proposal forget lineage locator is cross-wired');
  if (binding.latestDecisionReceiptHandle !== receipt.sourceRef)
    throw new Error('F276 proposal forget decision locator is cross-wired');
  const decisionRaw = await read.readProposalForgetValue({
    family: 'dispositionDecisionLocator',
    id: receipt.sourceRef,
  });
  const decision = parseProposalDispositionDecisionReceiptLocator(decisionRaw);
  if (
    !decisionRaw ||
    !decision ||
    decision.bindingKey !== bindingKey ||
    decision.rootCandidateId !== binding.rootCandidateId ||
    decision.candidateKey !== PersonMemoryKeys.candidate(ownerUserId, terminal.candidateId)
  )
    throw new Error('F276 proposal forget decision locator is cross-wired');

  const { receiptRaw, ownerScore, subjectScore } = await read.readProposalForgetDisposition({
    receiptRef: receipt.sourceRef,
    subjectRef: receipt.subjectRef,
  });
  if (
    receiptRaw !== JSON.stringify(receipt) ||
    ownerScore !== String(receipt.decidedAt) ||
    subjectScore !== String(receipt.decidedAt)
  ) {
    throw new Error('F276 proposal forget F281 receipt/index invariant failed');
  }
  return {
    bindingRaw,
    lineageRef: binding.opaqueLineageHandle,
    lineageRaw,
    decisionRef: receipt.sourceRef,
    decisionRaw,
    subjectRef: receipt.subjectRef,
    receiptRaw,
    score: ownerScore,
  };
}

type LineageResult =
  | { outcome: 'absent' | 'person_bound' | 'conflict' }
  | {
      outcome: 'eligible';
      lineage: PeopleProposalForgetFinish['lineage'];
      deferred: PeopleProposalForgetFinish['deferred'];
      disposition: PeopleProposalForgetFinish['disposition'];
      revision: string;
      candidates: Snapshot['candidate'][];
    };

export async function loadForgetLineage(
  read: ForgetRead,
  ownerUserId: string,
  proposalId: CaptureCandidateId,
): Promise<LineageResult> {
  const byId = new Map<CaptureCandidateId, Snapshot>();
  async function readCandidate(id: CaptureCandidateId) {
    const cached = byId.get(id);
    if (cached) return cached;
    const raw = await read.readProposalForgetValue({ family: 'candidate', id });
    if (!raw) return null;
    const candidate = candidateSchema.parse(JSON.parse(raw));
    if (candidate.candidateId !== id || candidate.ownerUserId !== ownerUserId) return null;
    const snapshot = { candidate, raw };
    byId.set(id, snapshot);
    return snapshot;
  }

  const exact = await readCandidate(proposalId);
  if (!exact) return { outcome: 'absent' };
  let root = exact;
  const ancestors = new Set<CaptureCandidateId>();
  while (true) {
    if (ancestors.has(root.candidate.candidateId) || ancestors.size >= limit) return { outcome: 'conflict' };
    const barrier = lineageBarrier(root);
    if (barrier) return { outcome: barrier };
    ancestors.add(root.candidate.candidateId);
    if (!root.candidate.replacesProposalId) break;
    const parent = await readCandidate(root.candidate.replacesProposalId);
    if (!parent) return { outcome: 'conflict' };
    root = parent;
  }

  const lineage = new Map<CaptureCandidateId, Snapshot>();
  let step = root;
  while (true) {
    const id = step.candidate.candidateId;
    if (lineage.has(id) || lineage.size >= limit) return { outcome: 'conflict' };
    const barrier = lineageBarrier(step);
    if (barrier) return { outcome: barrier };
    lineage.set(id, step);
    if (!step.candidate.replacedByProposalId) break;
    const next = await readCandidate(step.candidate.replacedByProposalId);
    if (!next || next.candidate.replacesProposalId !== id) return { outcome: 'conflict' };
    step = next;
  }
  if (!lineage.has(proposalId)) return { outcome: 'conflict' };
  const values = [...lineage.values()];
  if (
    !values.slice(0, -1).every(({ candidate }) => candidate.state === 'withdrawn') ||
    !['rejected', 'withdrawn'].includes(step.candidate.state)
  )
    return { outcome: 'conflict' };

  for (const id of lineage.keys()) {
    const [owner, person] = await Promise.all([
      read.readProposalForgetValue({ family: 'candidateOwner', id }),
      read.readProposalForgetValue({ family: 'candidatePerson', id }),
    ]);
    if (owner !== ownerUserId) return { outcome: 'conflict' };
    if (person) return { outcome: 'person_bound' };
  }

  const disposition = await validateDisposition(read, ownerUserId, values);
  const receiptIds = new Set(values.flatMap(({ candidate }) => candidate.deferredReceiptId ?? []));
  const deferred = (
    await Promise.all(
      [...receiptIds].map(async (id) => {
        const raw = await read.readProposalForgetValue({ family: 'deferredReceipt', id });
        if (!raw) return null;
        const receipt = deferredPersonMemoryReceiptSchema.parse(JSON.parse(raw));
        if (receipt.ownerUserId !== ownerUserId || receipt.receiptId !== id)
          throw new Error('F276 proposal forget deferred receipt is cross-wired');
        return {
          receiptId: id,
          raw,
          dedupeHash: receipt.dedupeHash,
          proposalId: receipt.proposalId,
          binding: receipt.registryBinding,
        };
      }),
    )
  ).filter((receipt) => receipt !== null);

  const members = await Promise.all(
    values.map(async ({ raw, candidate }) => {
      const { candidateId: id, deltaFingerprint, deferredReceiptId } = candidate;
      const suppressionRaw = await read.readProposalForgetValue({ family: 'suppression', id });
      const suppression = suppressionRaw ? personMemorySuppressionTokenSchema.parse(JSON.parse(suppressionRaw)) : null;
      if (suppression && (suppression.ownerUserId !== ownerUserId || suppression.candidateId !== id))
        throw new Error('F276 proposal forget suppression token is cross-wired');
      return {
        proposalId: id,
        raw,
        ...(suppression && suppressionRaw
          ? { suppression: { raw: suppressionRaw, subjectRefs: suppression.subjectRefs } }
          : {}),
        ...(deltaFingerprint && !deferredReceiptId ? { deltaFingerprint } : {}),
      };
    }),
  );
  const revision =
    'sha256:' +
    createHash('sha256')
      .update(JSON.stringify(members.map(({ proposalId, raw }) => [proposalId, raw])))
      .digest('hex');
  return { outcome: 'eligible', revision, lineage: members, deferred, disposition, candidates: values.map(({ candidate }) => candidate) };
}

export async function dispatchPeopleProposalForgetInspect(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  read: MemoryPeopleProposalForgetReadStore,
  value: unknown,
): Promise<PeopleProposalForgetPreview> {
  const { proposalId } = peopleProposalForgetInspectSchema.parse(value).input;
  const caller = await host.caller();
  if (caller.viewer.type !== 'user') return { outcome: 'absent' };
  await host.assertCurrent();
  if (!(await read.admitProposalForgetInspect({ proposalId }))) return { outcome: 'absent' };
  const result = await loadForgetLineage(read, caller.userId, proposalId);
  await host.assertCurrent();
  if (result.outcome !== 'eligible') return { outcome: result.outcome };
  return {
    outcome: 'eligible',
    count: result.lineage.length,
    revision: result.revision,
    proposalIds: result.lineage.map((member) => member.proposalId),
  };
}

export async function dispatchPeopleProposalForget(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  read: MemoryPeopleProposalForgetReadStore,
  write: MemoryPeopleProposalForgetWriteStore,
  value: unknown,
): Promise<PeopleProposalForgetWriteResult> {
  const { input } = peopleProposalForgetDispatchSchema.parse(value);
  const caller = await host.caller();
  if (input.kind === 'browser_proposal' && caller.viewer.type !== 'user') return { outcome: 'conflict' };
  await host.assertCurrent();
  const grant = await write.admitProposalForget(input);
  if (!grant) return { outcome: 'conflict' };
  const { proposalId, requestId } = input;
  const coordinate = { proposalId, requestId };
  const validatedReceipt = (value: unknown) => {
    const receipt = personMemoryDeletionReceiptSchema.parse(value);
    if (receipt.requestId !== requestId || receipt.ownerUserId !== caller.userId)
      throw new Error('F276 proposal forget receipt is cross-wired');
    return receipt;
  };
  const previous = await write.readProposalForgetReceipt(coordinate);
  await host.assertCurrent();
  if (previous) {
    const receipt = validatedReceipt(previous);
    return { outcome: receipt.verdict, receipt };
  }

  const loaded = await loadForgetLineage(read, caller.userId, proposalId);
  const newReceipt = (verdict: 'purged' | 'already_absent', purgedSurfaceCounts: { [surface: string]: number }) =>
    personMemoryDeletionReceiptSchema.parse({
      requestId,
      ownerUserId: caller.userId,
      completedAt: grant.requestedAt,
      purgedSurfaceCounts,
      verdict,
    });
  const readback = async (result: Promise<PeopleProposalForgetWriteResult>) => {
    const read = peopleProposalForgetWriteResultSchema.parse(await result);
    await host.assertCurrent();
    if (!('receipt' in read)) return read;
    const receipt = validatedReceipt(read.receipt);
    return { outcome: receipt.verdict, receipt };
  };
  const recordAbsence = () =>
    readback(write.recordProposalForgetAbsence({ ...coordinate, receipt: newReceipt('already_absent', {}) }));
  await host.assertCurrent();
  if (loaded.outcome === 'absent') return await recordAbsence();
  if (loaded.outcome !== 'eligible') return { outcome: loaded.outcome };
  if (input.kind === 'browser_proposal' && input.expectedRevision !== loaded.revision)
    return { outcome: 'stale_revision' };
  const { lineage, deferred, disposition } = loaded;
  const begin = { ...coordinate, rootProposalId: lineage[0].proposalId };
  const reservation = peopleProposalForgetBeginResultSchema.parse(await write.reserveProposalForget(begin));
  await host.assertCurrent();
  if (reservation.status === 'replayed') {
    const receipt = validatedReceipt(reservation.receipt);
    return { outcome: receipt.verdict, receipt };
  }
  if (reservation.status === 'conflict') return { outcome: 'conflict' };
  if (reservation.status === 'absent') return await recordAbsence();
  return readback(
    write.finishProposalForget({
      ...begin,
      lineage,
      deferred,
      disposition,
      receipt: newReceipt('purged', {
        candidates: lineage.length,
        deferredReceipts: deferred.length,
        dispositionEntries: disposition ? 1 : 0,
      }),
    }),
  );
}
