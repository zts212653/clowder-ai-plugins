import type { CaptureCandidateId, PersonId } from '@clowder-ai/plugin-memory-contract/people';
import type { StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import { parseStoredCandidate } from './person-memory-decision-types.js';
import {
  parseDispositionLineageBinding,
  parseDispositionLineageHandleLocator,
  parseProposalDispositionLineageBinding,
  parseProposalDispositionLineageHandleLocator,
} from './person-memory-disposition-records.js';
import { PersonMemoryKeys } from './person-memory-keys.js';

export interface DispositionClosureSource {
  readCandidate(proposalId: CaptureCandidateId): Promise<string | null>;
  checkCandidateMembership(input: { proposalId: CaptureCandidateId; personId: PersonId; membership: 'materialized' | 'target' }): Promise<boolean>;
  readLineageBinding(rootProposalId: CaptureCandidateId): Promise<string | null>;
  readLineageLocator(handle: string): Promise<string | null>;
}
interface Closure {
  ownerUserId: string;
  root: StoredPersonMemoryCandidate;
  current: StoredPersonMemoryCandidate;
  chain: StoredPersonMemoryCandidate[];
  bindingKey: string;
}
export interface PersonMemoryDispositionClosure extends Closure {
  status: 'eligible';
  closurePersonId: PersonId;
}
export interface PersonMemoryProposalDispositionClosure extends Closure {
  status: 'proposal_purge_eligible';
}

export type DispositionClosureResult =
  | PersonMemoryDispositionClosure | PersonMemoryProposalDispositionClosure
  | { status: 'unbound_or_mixed_forget_dependency' }
  | { status: 'unknown' };

const MAX_LINEAGE_HOPS = 32;
const personIdFor = (candidate: StoredPersonMemoryCandidate) => candidate.materializedPersonId ?? candidate.targetPersonId;

/** Reconstruct the existing exact-member lineage under the authenticated caller's namespace. */
export class PersonMemoryDispositionClosureReader {
  constructor(private readonly source: DispositionClosureSource) {}

  async read(ownerUserId: string, current: StoredPersonMemoryCandidate): Promise<DispositionClosureResult> {
    const chain: StoredPersonMemoryCandidate[] = [];
    const seen = new Set<string>();
    let candidate = current;
    while (true) {
      if (candidate.ownerUserId !== ownerUserId || seen.has(candidate.candidateId) || chain.length >= MAX_LINEAGE_HOPS)
        return { status: 'unknown' };
      seen.add(candidate.candidateId);
      chain.push(candidate);
      if (!candidate.replacesProposalId) break;
      const raw = await this.source.readCandidate(candidate.replacesProposalId);
      let older: StoredPersonMemoryCandidate | null;
      try {
        older = parseStoredCandidate(raw);
      } catch {
        return { status: 'unknown' };
      }
      if (!older || older.candidateId !== candidate.replacesProposalId) return { status: 'unknown' };
      candidate = older;
    }
    const root = candidate;
    const bindingKey = PersonMemoryKeys.dispositionLineageBinding(ownerUserId, root.candidateId);
    const shared = { ownerUserId, root, current, chain, bindingKey };
    if (chain.every((item) => personIdFor(item) === undefined)) return { ...shared, status: 'proposal_purge_eligible' };
    const closurePersonId = personIdFor(current);
    if (!closurePersonId) return { status: 'unbound_or_mixed_forget_dependency' };
    for (const item of chain) {
      if (personIdFor(item) !== closurePersonId ||
        (item.dispositionLineageBindingKey !== undefined && item.dispositionLineageBindingKey !== bindingKey) ||
        !await this.source.checkCandidateMembership({
          proposalId: item.candidateId, personId: closurePersonId,
          membership: item.materializedPersonId ? 'materialized' : 'target',
        })) return { status: 'unbound_or_mixed_forget_dependency' };
    }
    return { ...shared, closurePersonId, status: 'eligible' };
  }

  async loadBinding(closure: PersonMemoryDispositionClosure) {
    const binding = parseDispositionLineageBinding(await this.source.readLineageBinding(closure.root.candidateId));
    if (!binding || binding.ownerUserId !== closure.ownerUserId || binding.closurePersonId !== closure.closurePersonId ||
      binding.rootCandidateId !== closure.root.candidateId) return null;
    const locator = parseDispositionLineageHandleLocator(await this.source.readLineageLocator(binding.opaqueLineageHandle));
    return locator?.bindingKey === closure.bindingKey && locator.closurePersonId === closure.closurePersonId ? binding : null;
  }

  async loadProposalBinding(closure: PersonMemoryProposalDispositionClosure) {
    const binding = parseProposalDispositionLineageBinding(await this.source.readLineageBinding(closure.root.candidateId));
    if (!binding || binding.ownerUserId !== closure.ownerUserId || binding.rootCandidateId !== closure.root.candidateId)
      return null;
    const locator = parseProposalDispositionLineageHandleLocator(await this.source.readLineageLocator(binding.opaqueLineageHandle));
    return locator?.bindingKey === closure.bindingKey && locator.rootCandidateId === closure.root.candidateId ? binding : null;
  }
}
