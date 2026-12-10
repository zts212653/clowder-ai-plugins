import {
  buildHumanDispositionLedgerReceipt,
  humanDispositionLedgerReceiptSchema,
  personMemorySuppressionTokenSchema,
  type DeferredPersonMemoryReceipt,
  type PersonIdentity,
} from '@clowder-ai/plugin-memory-contract/people';
import {
  parseDispositionDecisionReceiptLocator,
  parseDispositionLineageBinding,
  parseDispositionLineageHandleLocator,
  parseProposalDispositionDecisionReceiptLocator,
  parseProposalDispositionLineageBinding,
  parseProposalDispositionLineageHandleLocator,
} from './person-memory-disposition-records.js';
import { parseClaim, parseEvent, parseRelationship, parseStoredCandidate } from './person-memory-records.js';
import { normalizePrivateAlias, PersonMemoryKeys } from './person-memory-keys.js';
import { encodePeopleStorageCoordinate as address } from './people-private-coordinate.js';
import type { createPrivatePeopleStore, PrivatePeopleKey } from './people-private-store.js';
import type { createPrivateWriteOpportunities } from './private-write-opportunities.js';

type Store = ReturnType<typeof createPrivatePeopleStore>;
type OwnerAccess = ReturnType<Store['forOwner']>;
type Opportunities = Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'purgeFromPersonClosure'>;
type Candidate = NonNullable<ReturnType<typeof parseStoredCandidate>>;

function decode(coordinate: string): PrivatePeopleKey {
  const [family, id, part] = JSON.parse(coordinate);
  return { family, ...(id === null ? {} : { id }), ...(part === null ? {} : { part }) } as PrivatePeopleKey;
}

export function readPersonForgetAggregate(
  access: OwnerAccess,
  { personId, ownerUserId, person }: { personId: string; ownerUserId: string; person: PersonIdentity | null },
) {
  const claims = access.ordered({ family: 'personClaims', id: personId }).map(({ member }) => {
    const row = parseClaim(access.get({ family: 'claim', id: member }));
    return row?.claimId === member ? row : null;
  });
  const relationships = access.ordered({ family: 'personRelationships', id: personId }).map(({ member }) => {
    const row = parseRelationship(access.get({ family: 'relationship', id: member }));
    return row?.relationshipId === member ? row : null;
  });
  if (!claims.every((row): row is NonNullable<typeof row> => row?.ownerUserId === ownerUserId && row.personId === personId) ||
    !relationships.every((row): row is NonNullable<typeof row> => row?.ownerUserId === ownerUserId && row.personId === personId)) return null;
  const claimIds = new Set<string>(claims.map(({ claimId }) => claimId));
  const relationshipIds = new Set<string>(relationships.map(({ relationshipId }) => relationshipId));
  const events = access.ordered({ family: 'personEvents', id: personId }).map(({ member }) => {
    const row = parseEvent(access.get({ family: 'event', id: member }));
    return row?.eventId === member ? row : null;
  });
  if (!events.every((row): row is NonNullable<typeof row> => row?.ownerUserId === ownerUserId && relationshipIds.has(row.relationshipId))) return null;
  const eventIds = new Set<string>(events.map(({ eventId }) => eventId));
  if (access.valuesForFamily('claim').some(({ value }) => {
    const row = parseClaim(value)!;
    return row.personId === personId && !claimIds.has(row.claimId);
  }) || access.valuesForFamily('relationship').some(({ value }) => {
    const row = parseRelationship(value)!;
    return row.personId === personId && !relationshipIds.has(row.relationshipId);
  }) || access.valuesForFamily('event').some(({ value }) => {
    const row = parseEvent(value)!;
    return relationshipIds.has(row.relationshipId) && !eventIds.has(row.eventId);
  })) return null;
  return { person, personId, ownerUserId, claims, relationships, events, claimIds, relationshipIds, eventIds };
}

function privateDispositionKeys(
  access: OwnerAccess,
  owner: string,
  personId: string,
  rows: Map<string, Candidate>,
  artifacts: Set<string>,
) {
  const keys: PrivatePeopleKey[] = [];
  const memberships: Array<{ key: PrivatePeopleKey; id: string }> = [];
  const required = new Set<string>();
  const verified = new Set<string>();
  const roots = new Map([...rows.keys()].map((id) => [PersonMemoryKeys.dispositionLineageBinding(owner, id), id]));
  for (const [candidateId, candidate] of rows) {
    const ledger = candidate.humanDispositionLedgerEntry;
    const entry = ledger?.episode;
    const ref = candidate.dispositionLineageBindingKey;
    if (!entry && !ref) continue;
    const root = ref && roots.get(ref);
    if (!root) return null;
    const bindingKey = { family: 'dispositionBinding', id: root } as const;
    const raw = access.get(bindingKey);
    const personBinding = parseDispositionLineageBinding(raw);
    if (personBinding) {
      const current = rows.get(personBinding.currentCandidateId);
      if (personBinding.ownerUserId !== owner || personBinding.closurePersonId !== personId ||
        personBinding.rootCandidateId !== root || !current ||
        current.dispositionLineageBindingKey !== ref) return null;
      const locatorKey = { family: 'dispositionLocator', id: personBinding.opaqueLineageHandle } as const;
      const locator = parseDispositionLineageHandleLocator(access.get(locatorKey));
      if (locator?.bindingKey !== ref || locator.closurePersonId !== personId ||
        ![bindingKey, locatorKey, { family: 'candidate', id: candidateId } as const]
          .every((key) => artifacts.has(address(key)))) return null;
      keys.push(bindingKey, locatorKey);
      const custody = { family: 'dispositionCustody', id: root } as const;
      const native = access.get(custody) === personBinding.opaqueLineageHandle;
      if (native) keys.push(custody);
      if (personBinding.latestDecisionReceiptHandle) {
        required.add(personBinding.latestDecisionReceiptHandle);
      } else if (!native || entry ||
        access.ordered({ family: 'dispositionSubject', id: personBinding.opaqueLineageHandle }).length) return null;
      if (!entry || !ledger) continue;
      const decisionKey = { family: 'dispositionDecisionLocator', id: entry.sourceRef } as const;
      const decision = parseDispositionDecisionReceiptLocator(access.get(decisionKey));
      const receiptKey = { family: 'dispositionReceipt', id: entry.sourceRef } as const;
      const ownerIndex = { family: 'dispositionEpisodes' } as const;
      const subjectIndex = { family: 'dispositionSubject', id: entry.subjectRef } as const;
      if (personBinding.currentCandidateId !== candidateId || personBinding.latestDecisionReceiptHandle !== entry.sourceRef ||
        entry.ownerUserId !== owner || entry.proposalId !== personBinding.currentOpaqueProposalHandle ||
        entry.subjectRef !== personBinding.opaqueLineageHandle || entry.interactionKind !== 'person_memory_proposal' ||
        decision?.bindingKey !== ref || decision.closurePersonId !== personId ||
        decision.candidateKey !== PersonMemoryKeys.candidate(owner, candidateId) || !artifacts.has(address(decisionKey)) ||
        access.get(receiptKey) !== JSON.stringify(buildHumanDispositionLedgerReceipt(ledger)) ||
        access.score(ownerIndex, entry.sourceRef) !== entry.decidedAt ||
        access.score(subjectIndex, entry.sourceRef) !== entry.decidedAt ||
        access.ordered(subjectIndex).length !== 1) return null;
      verified.add(entry.sourceRef);
      keys.push(decisionKey, receiptKey);
      memberships.push({ key: ownerIndex, id: entry.sourceRef }, { key: subjectIndex, id: entry.sourceRef });
      continue;
    }
    const binding = parseProposalDispositionLineageBinding(raw);
    if (!binding || !entry || binding.ownerUserId !== owner || binding.rootCandidateId !== root ||
      binding.currentCandidateId !== candidateId || binding.latestDecisionReceiptHandle !== entry.sourceRef) return null;
    const locatorKey = { family: 'dispositionLocator', id: binding.opaqueLineageHandle } as const;
    const locator = parseProposalDispositionLineageHandleLocator(access.get(locatorKey));
    const decisionKey = { family: 'dispositionDecisionLocator', id: entry.sourceRef } as const;
    const decision = parseProposalDispositionDecisionReceiptLocator(access.get(decisionKey));
    if (!locator || locator.bindingKey !== ref || locator.rootCandidateId !== root ||
      !decision || decision.bindingKey !== ref || decision.rootCandidateId !== root ||
      decision.candidateKey !== PersonMemoryKeys.candidate(owner, candidateId)) return null;
    const receiptKey = { family: 'dispositionReceipt', id: entry.sourceRef } as const;
    const receipt = access.get(receiptKey);
    const parsed = receipt && humanDispositionLedgerReceiptSchema.parse(JSON.parse(receipt));
    if (!parsed || parsed.sourceRef !== entry.sourceRef || parsed.subjectRef !== entry.subjectRef ||
      parsed.interactionKind !== entry.interactionKind ||
      parsed.decidedAt !== entry.decidedAt || entry.ownerUserId !== owner) return null;
    keys.push(bindingKey, locatorKey, decisionKey, receiptKey, { family: 'proposalForgetFence', id: root });
  }
  return [...required].every((sourceRef) => verified.has(sourceRef)) ? { keys, memberships } : null;
}

export function purgePrivatePerson(
  store: Store,
  opportunities: Opportunities,
  access: OwnerAccess,
  aggregate: NonNullable<ReturnType<typeof readPersonForgetAggregate>>,
): { verdict: 'already_absent' | 'purged'; counts: Record<string, number> } | null {
  const { person, personId, ownerUserId: owner, claimIds, relationshipIds, eventIds } = aggregate;
  const artifactSet = { family: 'personArtifacts', id: personId } as const;
  const artifacts = access.ordered(artifactSet);
  const drop = new Map<string, PrivatePeopleKey>();
  const remove = (key: PrivatePeopleKey) => drop.set(address(key), key);
  const aliases = new Set(person?.privateAliases.map(normalizePrivateAlias));
  for (const coordinate of access.memberCoordinates(personId)) {
    const key = decode(coordinate);
    if (key.family === 'alias') aliases.add(key.id);
  }
  const candidates = new Map<string, Candidate>();
  const allCandidates = new Map(access.valuesForFamily('candidate').map(({ coordinate, value }) => {
    const row = parseStoredCandidate(value)!;
    if (coordinate !== address({ family: 'candidate', id: row.candidateId }))
      throw new Error('Person proposal identity does not match its storage coordinate');
    return [row.candidateId as string, row] as const;
  }));
  const queue = [
    ...access.ordered({ family: 'personCandidates', id: personId }).map(({ member }) => member),
    ...access.ordered({ family: 'targetCandidates', id: personId }).map(({ member }) => member),
    ...[...allCandidates].flatMap(([id, row]) =>
      row.targetPersonId === personId || row.materializedPersonId === personId ||
      access.get({ family: 'candidatePerson', id }) === personId ? [id] : []),
  ];
  for (const id of queue) {
    if (candidates.has(id)) continue;
    const row = allCandidates.get(id);
    const locator = access.get({ family: 'candidateOwner', id });
    const bound = access.get({ family: 'candidatePerson', id });
    if (!row || row.ownerUserId !== owner || (locator && locator !== owner) ||
      (bound && bound !== personId) ||
      (row.targetPersonId && row.targetPersonId !== personId) ||
      (row.materializedPersonId && row.materializedPersonId !== personId)) return null;
    if ((row.replacesProposalId && allCandidates.get(row.replacesProposalId)?.replacedByProposalId !== id) ||
      (row.replacedByProposalId && allCandidates.get(row.replacedByProposalId)?.replacesProposalId !== id)) return null;
    candidates.set(id, row);
    if (row.replacesProposalId) queue.push(row.replacesProposalId);
    if (row.replacedByProposalId) queue.push(row.replacedByProposalId);
  }

  const dispositions = privateDispositionKeys(access, owner, personId, candidates, new Set(artifacts.map(({ member }) => member)));
  if (!dispositions) return null;
  dispositions.keys.forEach(remove);
  const entityRefs = new Set<string>();
  for (const { coordinate, value } of access.valuesForFamily('workspaceEntityPerson')) {
    if (value !== personId) continue;
    const key = decode(coordinate);
    if (key.family !== 'workspaceEntityPerson') return null;
    entityRefs.add(key.id);
    remove(key);
  }
  if (person?.workspaceEntityLink?.state === 'linked' && !entityRefs.has(person.workspaceEntityLink.entityRef) &&
    store.deferred.listBound(owner, 'registered_entity', person.workspaceEntityLink.entityRef).length) return null;
  const receipts = new Map<string, DeferredPersonMemoryReceipt>();
  const addReceipt = (receipt: DeferredPersonMemoryReceipt) => {
    if (receipt.ownerUserId !== owner ||
      (receipt.proposalId && !candidates.has(receipt.proposalId)) ||
      (receipt.registryBinding?.kind === 'registered_person' && receipt.registryBinding.ref !== personId) ||
      (receipt.registryBinding?.kind === 'registered_entity' &&
        !entityRefs.has(receipt.registryBinding.ref))) return false;
    receipts.set(receipt.receiptId, receipt);
    return true;
  };
  if (!store.deferred.listBound(owner, 'registered_person', personId).every(addReceipt)) return null;
  for (const entity of entityRefs) {
    if (!store.deferred.listBound(owner, 'registered_entity', entity).every(addReceipt)) return null;
  }
  const lineages = new Set<string>();
  const candidateMemberships: Array<{ id: string; key: PrivatePeopleKey }> = [];
  for (const [id, candidate] of candidates) {
    if (candidate.deferredReceiptId) {
      const receipt = store.deferred.get(owner, candidate.deferredReceiptId);
      if (!receipt || !addReceipt(receipt)) return null;
    }
    if (!store.deferred.listByProposal(owner, id).every(addReceipt)) return null;
    if (candidate.writeOpportunityLineage) lineages.add(candidate.writeOpportunityLineage.dedupeLineage);
    const raw = access.get({ family: 'suppression', id });
    if (raw) {
      const token = personMemorySuppressionTokenSchema.parse(JSON.parse(raw));
      if (token.ownerUserId !== owner || token.candidateId !== id) return null;
    }
    for (const coordinate of access.memberCoordinates(id)) {
      const key = decode(coordinate);
      if ((key.family === 'personCandidates' || key.family === 'targetCandidates') && key.id !== personId) return null;
      if (key.family === 'pending' || key.family === 'settled' || key.family === 'suppressionSubject')
        candidateMemberships.push({ id, key });
    }
    for (const family of ['candidate', 'candidateOwner', 'candidatePerson', 'candidateDecisions', 'suppression'] as const)
      remove({ family, id });
  }
  for (const receipt of receipts.values()) {
    if (receipt.writeOpportunityLineage) lineages.add(receipt.writeOpportunityLineage.dedupeLineage);
  }
  for (const [id, candidate] of allCandidates) {
    if (!candidates.has(id) && candidate.writeOpportunityLineage && lineages.has(candidate.writeOpportunityLineage.dedupeLineage))
      return null;
  }
  for (const lineage of lineages) {
    if (store.deferred.listByLineage(owner, lineage).some(({ receiptId }) => !receipts.has(receiptId))) return null;
  }
  for (const { coordinate, value } of access.valuesForFamily('deferredDedupe')) {
    const boundId = value.replace(/^(receipt|proposal):/, '');
    if (candidates.has(boundId) || receipts.has(boundId)) remove(decode(coordinate));
  }

  for (const family of ['person', 'personArtifacts', 'personClaims', 'personRelationships', 'personEvents',
    'primaryRelationship', 'personCandidates', 'targetCandidates', 'ownerActionGeneration'] as const)
    remove({ family, id: personId });
  for (const claimId of claimIds) remove({ family: 'claim', id: claimId });
  for (const eventId of eventIds) {
    remove({ family: 'event', id: eventId });
    remove({ family: 'eventSuccessor', id: eventId });
  }
  for (const relationshipId of relationshipIds) {
    if (access.ordered({ family: 'relationshipEvents', id: relationshipId }).some(({ member }) => !eventIds.has(member)))
      return null;
    remove({ family: 'relationship', id: relationshipId });
    remove({ family: 'relationshipEvents', id: relationshipId });
  }
  for (const family of ['currentClaim', 'decision', 'undo'] as const) {
    for (const { coordinate } of access.valuesForFamily(family)) {
      const key = decode(coordinate);
      if ('id' in key && (family === 'currentClaim' ? key.id === personId : candidates.has(key.id))) remove(key);
    }
  }
  for (const family of ['redaction', 'ownerActionReceipt', 'correction', 'amendment'] as const) {
    for (const { coordinate, value } of access.valuesForFamily(family)) {
      const { id, itemId, eventId, claimId } = JSON.parse(value);
      if (claimIds.has(id ?? itemId ?? claimId) || eventIds.has(id ?? itemId ?? eventId)) remove(decode(coordinate));
    }
  }
  for (const { member } of artifacts) {
    if (drop.has(member)) continue;
    const key = decode(member);
    if (key.family === 'alias') aliases.add(key.id);
    else if (key.family === 'workspaceEntityPerson' || key.family === 'deferredDedupe' ||
      key.family === 'pending' || key.family === 'settled' || key.family === 'suppressionSubject') continue;
    else if (access.get(key) || access.ordered(key).length) return null;
  }

  if (!person && !artifacts.length && !aliases.size && !receipts.size &&
    ![...drop.values()].some((key) => access.get(key) !== null || access.ordered(key).length > 0))
    return { verdict: 'already_absent' as const, counts: {} };

  for (const key of drop.values()) {
    access.removeValue(key);
    access.removeCollection(key);
  }
  for (const alias of aliases) access.removeFrom({ family: 'alias', id: alias }, personId);
  for (const { key, id } of [...candidateMemberships, ...dispositions.memberships]) access.removeFrom(key, id);
  store.deferred.purgeFromPersonClosure(owner, new Set(receipts.keys()));
  opportunities.purgeFromPersonClosure(owner, lineages, new Set(candidates.keys()));
  return {
    verdict: 'purged' as const,
    counts: { artifacts: drop.size, aliases: aliases.size, candidates: candidates.size, deferredReceipts: receipts.size },
  };
}
