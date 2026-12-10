import {
  captureCandidateIdSchema,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeopleSubjectPort,
  type PeopleSubjectProof,
  peopleSubjectInputSchema,
  personMemorySuppressionTokenSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import { normalizeCandidatePhrase, resolveRegisteredPeopleTarget } from '../people/people-registered-target.js';
import { candidateSubjectRefs } from '../people/person-memory-candidate-subject.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from '../people/person-memory-decision-types.js';
import { PersonMemoryDispositionClosureReader } from '../people/PersonMemoryDispositionClosure.js';
import { normalizePrivateAlias } from '../people/person-memory-keys.js';

export function createPeopleSubjectMatcher(
  registry: Pick<EntityRegistryStore, 'resolveExactAlias'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  read: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members'>,
  proof: MemoryPeopleSubjectPort,
) {
  const readCandidate = (id: string) => read.get({ family: 'candidate', id });
  const resolver = new PersonMemoryDispositionClosureReader({
    readCandidate,
    checkCandidateMembership: (input) => proof.checkDispositionCandidate(input),
    readLineageBinding: (rootProposalId) => proof.readDispositionBinding({ rootProposalId }),
    readLineageLocator: (handle) => proof.readDispositionLocator({ handle }),
  });

  return async (phrase: string) => {
    const normalizedSubject = normalizeCandidatePhrase(phrase);
    const normalizedAlias = normalizePrivateAlias(phrase);
    if (!normalizedSubject) return null;
    try {
      const { userId } = await source.caller();
      await source.assertCurrent();
      if ((await resolveRegisteredPeopleTarget(registry, read, userId, phrase)).kind !== 'absent') return null;
      const hasEntityProposal = async (state: 'pending' | 'settled') =>
        (await proof.listEntityProposals({ state })).some((candidate) =>
          candidate.ownerUserId === userId && candidate.status === (state === 'pending' ? 'pending' : 'rejected') &&
          (candidate.visibilityScope === 'workspace' || candidate.visibilityScope === 'private:' + userId) &&
          [candidate.canonicalName, ...candidate.aliases].some((alias) => normalizeCandidatePhrase(alias) === normalizedSubject));
      if (await hasEntityProposal('pending')) return null;

      let match: StoredPersonMemoryCandidate | null = null;
      for (const id of await proof.listPendingCandidates()) {
        const current = parseStoredCandidate(await readCandidate(id));
        if (!current || current.ownerUserId !== userId || current.candidateId !== id ||
          current.publication.state !== 'anchored' ||
          !['pending_approval', 'not_now', 'partially_materialized'].includes(current.state)) return null;
        if (candidateSubjectRefs(current).includes(normalizedAlias)) {
          match = current;
          break;
        }
      }
      if (!match) {
        if (await hasEntityProposal('settled')) return null;
        const suppressed = await proof.listSuppressedCandidates({ normalizedSubject: normalizedAlias });
        const tokens = (await Promise.all(suppressed.map(async (id) => {
          const proposalId = captureCandidateIdSchema.parse(id);
          const raw = await proof.readDispositionSuppression({ proposalId });
          if (!raw) return [];
          const parsed = personMemorySuppressionTokenSchema.safeParse(JSON.parse(raw));
          return parsed.success && parsed.data.ownerUserId === userId && parsed.data.candidateId === id &&
            parsed.data.subjectRefs.includes(normalizedAlias) ? [parsed.data] : [];
        }))).flat().sort((left, right) => right.createdAt - left.createdAt || left.candidateId.localeCompare(right.candidateId));
        if (!tokens[0]) return null;
        match = parseStoredCandidate(await readCandidate(tokens[0].candidateId));
        if (!match || match.candidateId !== tokens[0].candidateId) return null;
      }

      const closure = await resolver.read(userId, match);
      if (closure.status !== 'eligible') return null;
      const binding = await resolver.loadBinding(closure);
      if (binding?.currentCandidateId !== match.candidateId || match.dispositionLineageBindingKey !== closure.bindingKey)
        return null;
      await source.assertCurrent();
      return { candidate: match, binding };
    } catch {
      return null;
    }
  };
}

export function createPeopleSubjectResolver(...deps: Parameters<typeof createPeopleSubjectMatcher>) {
  const match = createPeopleSubjectMatcher(...deps);
  return async (value: unknown): Promise<PeopleSubjectProof> => {
    const result = await match(peopleSubjectInputSchema.parse(value).phrase);
    return result ? {
      status: 'verified',
      subjectRef: result.binding.opaqueLineageHandle,
      currentSupersessionKey: result.binding.currentOpaqueSupersessionHandle,
    } : { status: 'unknown' };
  };
}
