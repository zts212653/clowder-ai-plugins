import {
  peopleDecisionCommitSchema,
  peopleDecisionKeySchema,
  peopleDecisionReceiptSchema,
  peopleUndoReceiptSchema,
  type MemoryPeopleDecisionStore,
  type PeopleDecisionKey,
} from '@clowder-ai/plugin-memory-contract/people';

import type { PeopleDecisionStorage } from './person-memory-decision-types.js';
import { parseStoredCandidate } from './person-memory-decision-types.js';
import { personMemorySerializedPlanSchema } from './person-memory-redis-plan.js';

const families: Readonly<Record<string, PeopleDecisionKey['family']>> = {
  candidate: 'candidate', person: 'person', alias: 'alias', claim: 'claim', relationship: 'relationship', event: 'event',
  'workspace-entity-person': 'workspaceEntityPerson', 'person-claims': 'personClaims',
  'person-relationships': 'personRelationships', 'person-events': 'personEvents', 'relationship-events': 'relationshipEvents',
  'candidate-person': 'candidatePerson', 'candidate-owner': 'candidateOwner', 'person-candidates': 'personCandidates',
  'person-artifacts': 'personArtifacts', 'primary-relationship': 'primaryRelationship', 'forget-fence': 'forgetFence',
  'deferred-dedupe': 'deferredDedupe', decision: 'decision', undo: 'undo', 'current-claim': 'currentClaim',
  pending: 'pending', settled: 'settled',
};

/** Interpret legacy references locally. The storage capability only receives declared coordinate fields. */
export function decodePeopleDecisionStorageKey(owner: string, key: string): PeopleDecisionKey {
  const [namespace, label, ownerPart, id, part, excess] = key.split(':');
  if (namespace !== 'person-memory' || !label || excess !== undefined) throw new Error('Unknown F276 key family');
  const family = families[label];
  if (family === 'candidateOwner') {
    if (!ownerPart || id !== undefined) throw new Error('Invalid F276 candidate index reference');
    return peopleDecisionKeySchema.parse({ family, id: decodeURIComponent(ownerPart) });
  }
  if (ownerPart !== encodeURIComponent(owner)) throw new Error('Foreign F276 storage coordinate');
  if (family === 'pending' || family === 'settled') {
    if (id !== undefined) throw new Error('Invalid F276 index reference');
    return { family };
  }
  if (!id) throw new Error('Missing F276 storage coordinate');
  if (family === 'alias') return peopleDecisionKeySchema.parse({ family, id: Buffer.from(id, 'base64url').toString('utf8') });
  if (family === 'currentClaim') return peopleDecisionKeySchema.parse({
    family, id: decodeURIComponent(id), part: part && Buffer.from(part, 'base64url').toString('utf8'),
  });
  return peopleDecisionKeySchema.parse({ family, id: decodeURIComponent(id), ...(part === undefined ? {} : { part: decodeURIComponent(part) }) });
}

export function createPeopleDecisionStorage(owner: string, port: MemoryPeopleDecisionStore): PeopleDecisionStorage {
  const bind = (key: string) => decodePeopleDecisionStorageKey(owner, key);
  const frame = (keys: readonly string[], args: {
    owner: string; proposalId: string; expectedCandidateRaw: string; updatedCandidate: string; plan: string;
  }) => {
    if (args.owner !== owner) throw new Error('Foreign F276 plan');
    const coordinates = keys.map(bind);
    const plan = personMemorySerializedPlanSchema.parse(JSON.parse(args.plan));
    return {
      proposalId: args.proposalId, expectedCandidateRaw: args.expectedCandidateRaw, updatedCandidateRaw: args.updatedCandidate,
      keys: coordinates,
      plan: {
        ...plan,
        mutations: plan.mutations.map((mutation) => {
          if ((mutation.op !== 'sadd' && mutation.op !== 'srem') || coordinates[mutation.keyIndex - 1]?.family !== 'personArtifacts')
            return mutation;
          return { op: mutation.op, keyIndex: mutation.keyIndex, artifact: bind(mutation.member) };
        }),
      },
    };
  };
  return {
    get: (key) => port.getDecisionValue(bind(key)),
    zrange: (key) => port.listDecisionValues(bind(key)),
    commitApproval(keys, args) {
      const candidate = parseStoredCandidate(args.expectedCandidateRaw);
      if (!candidate || candidate.ownerUserId !== owner || candidate.candidateId !== args.proposalId)
        throw new Error('Foreign F276 approval snapshot');
      return port.commitDecision(peopleDecisionCommitSchema.parse({
        kind: 'approve', ...frame(keys, args), receipt: peopleDecisionReceiptSchema.parse(JSON.parse(args.decisionReceipt)),
        pendingScore: candidate.createdAt,
      }));
    },
    commitUndo(keys, args) {
      return port.commitDecision(peopleDecisionCommitSchema.parse({
        kind: 'undo', ...frame(keys, args), receipt: peopleUndoReceiptSchema.parse(JSON.parse(args.undoReceipt)),
        pendingAction: args.pendingAction,
      }));
    },
  };
}
