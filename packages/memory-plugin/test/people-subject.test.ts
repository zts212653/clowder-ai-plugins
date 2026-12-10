import assert from 'node:assert/strict';
import test from 'node:test';
import {
  peopleSubjectResultSchema,
  type MemoryPeopleSubjectPort,
} from '@clowder-ai/plugin-memory-contract/people';
import { createPeopleSubjectResolver } from '../src/operations/people-subject.js';
import { PersonMemoryKeys } from '../src/people/person-memory-keys.js';

const owner = 'owner-one';
const proposalId = 'person_candidate_subject_proof';
const personId = 'person_fixture';
const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, proposalId);
const opaque = (kind: string, byte: number) => 'f281_' + kind + '_' + Buffer.alloc(32, byte).toString('base64url');

test('exact subject proof obeys F260 precedence, legacy F276 lineage, and current owner scope', async () => {
  const lineage = opaque('lineage', 1);
  const supersession = opaque('supersession', 2);
  let userId = owner;
  let dormant = false;
  let registered = false;
  let entityState: 'pending' | 'settled' | undefined;
  let matchingLocator = true;
  let revoked = false;
  let bindingReads = 0;
  const proof: MemoryPeopleSubjectPort = {
    async listPendingCandidates() { return dormant ? [] : [proposalId]; },
    async listSuppressedCandidates(input) { return input.normalizedSubject === 'atlas' && dormant ? [proposalId] : []; },
    async listEntityProposals({ state }) {
      return state === entityState ? [{
        ownerUserId: owner, proposalId: 'f260', visibilityScope: 'workspace',
        canonicalName: 'Atlas', aliases: [], status: state === 'pending' ? 'pending' : 'rejected',
      }] : [];
    },
    async checkDispositionCandidate(request) {
      assert.deepEqual(request, { proposalId, personId, membership: 'target' });
      return true;
    },
    async readDispositionBinding(input) {
      bindingReads += 1;
      assert.equal(input.rootProposalId, proposalId);
      return JSON.stringify({
        version: 1, ownerUserId: owner, closurePersonId: personId, rootCandidateId: proposalId,
        currentCandidateId: proposalId, opaqueLineageHandle: lineage, currentOpaqueProposalHandle: opaque('proposal', 3),
        currentOpaqueSupersessionHandle: supersession,
      });
    },
    async readDispositionLocator({ handle }) {
      assert.equal(handle, lineage);
      return matchingLocator ? JSON.stringify({ bindingKey, closurePersonId: personId }) : null;
    },
    async readDispositionSuppression() {
      return JSON.stringify({
        tokenId: 'person_suppression_subject_proof', ownerUserId: owner,
        candidateId: proposalId, createdAt: 200, subjectRefs: ['atlas'],
      });
    },
  };
  const resolve = createPeopleSubjectResolver({
    resolveExactAlias: (alias, readOwner) => registered && alias === 'Atlas' && readOwner === owner
      ? [{ entityId: 'entity-1', canonicalName: 'Atlas', matchedAlias: 'Atlas', type: 'person', provenance: [], sourceRevision: 'current1' }]
      : [],
  }, {
    async caller() { return { userId, viewer: { type: 'user' }, threadId: '', invocationId: 'subject-proof' }; },
    async assertCurrent() { if (revoked) throw new Error('revoked'); },
  }, {
    async members() { return []; },
    async get({ family, id }) {
      assert.equal(family, 'candidate');
      if (id !== proposalId) return null;
      return JSON.stringify({
        candidateId: proposalId, ownerUserId: owner, requesterCatId: 'cat-one', createdAt: 100,
        state: dormant ? 'rejected' : 'pending_approval', targetPersonId: personId,
        publication: { state: 'anchored' }, dispositionLineageBindingKey: bindingKey,
        ...(!dormant ? { personDraft: { displayName: 'Atlas', privateAliases: ['Atlas'] } } : {}),
        sourceMessageRef: { threadId: 'thread-one', messageId: 'message-one', kind: 'message' },
        claimDrafts: [], remainingDraftIds: [],
      });
    },
  }, proof);

  const result = (phrase = 'Atlas') => resolve({ phrase }).then(peopleSubjectResultSchema.parse);
  const verified = { status: 'verified', subjectRef: lineage, currentSupersessionKey: supersession };
  const unknown = { status: 'unknown' };
  assert.deepEqual(await result('ＡＴＬＡＳ'), verified);
  entityState = 'pending';
  assert.deepEqual(await result(), unknown);
  assert.equal(bindingReads, 1);
  entityState = 'settled';
  assert.deepEqual(await result(), verified);
  dormant = true;
  assert.deepEqual(await result(), unknown);
  entityState = undefined;
  assert.deepEqual(await result(), verified);
  registered = true;
  assert.deepEqual(await result(), unknown);
  registered = false;
  assert.deepEqual(await result('similar Atlas'), unknown);
  matchingLocator = false;
  assert.deepEqual(await result(), unknown);
  matchingLocator = true;
  userId = 'foreign';
  assert.deepEqual(await result(), unknown);
  userId = owner;
  revoked = true;
  assert.deepEqual(await result(), unknown);
});
