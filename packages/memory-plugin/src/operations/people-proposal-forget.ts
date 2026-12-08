import { createHash } from 'node:crypto';
import {
  type CaptureCandidateId,
  type MemoryPeopleProposalForgetReadStore,
  type PeopleProposalForgetPreview,
  buildHumanDispositionLedgerReceipt,
  captureCandidateIdSchema,
  deferredPersonMemoryReceiptIdSchema,
  deferredPersonMemoryReceiptSchema,
  humanDispositionFeedbackInputSchema,
  humanDispositionLedgerEntrySchema,
  peopleProposalForgetInspectSchema,
  personIdSchema,
  personMemorySuppressionTokenSchema,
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
  materializedPersonId: personIdSchema.optional(),
  approval: z.object({ approvedDraftIds: z.string().array() }).optional(),
  latestHumanDisposition: humanDispositionFeedbackInputSchema.optional(),
  humanDispositionLedgerEntry: humanDispositionLedgerEntrySchema.optional(),
  dispositionLineageBindingKey: z.string().trim().min(1).optional(),
  deferredReceiptId: deferredPersonMemoryReceiptIdSchema.optional(),
});
type Snapshot = { raw: string; candidate: z.infer<typeof candidateSchema> };

function lineageBarrier({ candidate }: Snapshot) {
  if (candidate.publication && !['anchored', 'legacy_unanchored'].includes(candidate.publication.state)) return 'conflict';
  if (candidate.materializedPersonId || candidate.targetPersonId || (candidate.approval?.approvedDraftIds.length ?? 0) > 0)
    return 'person_bound';
  return null;
}

async function validateDisposition(
  read: MemoryPeopleProposalForgetReadStore,
  ownerUserId: string,
  lineage: readonly Snapshot[],
) {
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
  if (terminal.dispositionLineageBindingKey !== bindingKey || !entry)
    throw new Error('F276 proposal forget disposition pair is incomplete');
  const binding = parseProposalDispositionLineageBinding(await read.readProposalForgetValue({
    family: 'dispositionBinding', id: root.candidateId,
  }));
  if (!binding || binding.ownerUserId !== ownerUserId || binding.rootCandidateId !== root.candidateId ||
    binding.currentCandidateId !== terminal.candidateId) throw new Error('F276 proposal forget binding is malformed');

  const receipt = buildHumanDispositionLedgerReceipt(entry);
  const locator = parseProposalDispositionLineageHandleLocator(await read.readProposalForgetValue({
    family: 'dispositionLineageLocator', id: binding.opaqueLineageHandle,
  }));
  if (!locator || locator.bindingKey !== bindingKey || locator.rootCandidateId !== binding.rootCandidateId)
    throw new Error('F276 proposal forget lineage locator is cross-wired');
  if (binding.latestDecisionReceiptHandle !== receipt.sourceRef)
    throw new Error('F276 proposal forget decision locator is cross-wired');
  const decision = parseProposalDispositionDecisionReceiptLocator(await read.readProposalForgetValue({
    family: 'dispositionDecisionLocator', id: receipt.sourceRef,
  }));
  if (!decision || decision.bindingKey !== bindingKey || decision.rootCandidateId !== binding.rootCandidateId ||
    decision.candidateKey !== PersonMemoryKeys.candidate(ownerUserId, terminal.candidateId))
    throw new Error('F276 proposal forget decision locator is cross-wired');

  const { receiptRaw, ownerScore, subjectScore } = await read.readProposalForgetDisposition({
    receiptRef: receipt.sourceRef,
    subjectRef: receipt.subjectRef,
  });
  if (receiptRaw !== JSON.stringify(receipt) || ownerScore !== String(receipt.decidedAt) ||
    subjectScore !== String(receipt.decidedAt)) {
    throw new Error('F276 proposal forget F281 receipt/index invariant failed');
  }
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

  const byId = new Map<CaptureCandidateId, Snapshot>();
  async function readCandidate(id: CaptureCandidateId) {
    const cached = byId.get(id);
    if (cached) return cached;
    const raw = await read.readProposalForgetValue({ family: 'candidate', id });
    if (!raw) return null;
    const candidate = candidateSchema.parse(JSON.parse(raw));
    if (candidate.candidateId !== id || candidate.ownerUserId !== caller.userId) return null;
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
  if (!values.slice(0, -1).every(({ candidate }) => candidate.state === 'withdrawn') ||
    !['rejected', 'withdrawn'].includes(step.candidate.state)) return { outcome: 'conflict' };

  for (const id of lineage.keys()) {
    const [owner, person] = await Promise.all([
      read.readProposalForgetValue({ family: 'candidateOwner', id }),
      read.readProposalForgetValue({ family: 'candidatePerson', id }),
    ]);
    if (owner !== caller.userId) return { outcome: 'conflict' };
    if (person) return { outcome: 'person_bound' };
  }

  await validateDisposition(read, caller.userId, values);
  const receiptIds = new Set(values.flatMap(({ candidate }) => candidate.deferredReceiptId ?? []));
  for (const id of receiptIds) {
    const raw = await read.readProposalForgetValue({ family: 'deferredReceipt', id });
    if (!raw) continue;
    const receipt = deferredPersonMemoryReceiptSchema.parse(JSON.parse(raw));
    if (receipt.ownerUserId !== caller.userId || receipt.receiptId !== id)
      throw new Error('F276 proposal forget deferred receipt is cross-wired');
  }
  for (const id of lineage.keys()) {
    const raw = await read.readProposalForgetValue({ family: 'suppression', id });
    if (!raw) continue;
    const token = personMemorySuppressionTokenSchema.parse(JSON.parse(raw));
    if (token.ownerUserId !== caller.userId || token.candidateId !== id)
      throw new Error('F276 proposal forget suppression token is cross-wired');
  }
  await host.assertCurrent();
  const revision = createHash('sha256')
    .update(JSON.stringify([...lineage].map(([id, { raw }]) => [id, raw])))
    .digest('hex');
  return { outcome: 'eligible', count: lineage.size, revision: 'sha256:' + revision, proposalIds: [...lineage.keys()] };
}
