import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  candidateClaimDraftSchema,
  candidateInteractionDraftSchema,
  captureCandidateIdSchema,
  createPeopleDispatchSchema,
  peopleProposalCardSchema,
  personMemoryResolvedSourceBundleSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { countOrdinaryTokens } from '../src/ordinary-token-counter.js';
import { projectCandidateInteractionInformedEvidence } from '../src/people/PersonMemoryInformedEvidence.js';
import {
  type StoredPersonMemoryCandidate,
  parseStoredCandidate,
} from '../src/people/person-memory-decision-types.js';
import { buildPersonMemoryProposalCard, personMemoryProposalCardText } from '../src/people/person-memory-proposal-card.js';
import { preflightPersonMemoryProposalCard, proposalSchemaPreflight } from '../src/people/person-memory-proposal-preflight.js';

const ownerUserId = 'fixture-owner';
const ownerDisplayName = '共同创作者';
const candidateId = captureCandidateIdSchema.parse('person_candidate_card');
const sourceRef = { kind: 'message' as const, threadId: 'fixture-thread', messageId: 'fixture-only-message' };
const fact = candidateClaimDraftSchema.parse({
  draftId: 'person_draft_fact', normalizedDraft: '记住与当前工作相关的判断', sourceRole: 'owner_explicit',
  evidenceExcerpt: '质量门禁优先。', decision: 'pending',
  payload: { kind: 'user_assessment', statement: '质量门禁优先。', assertedBy: 'owner', stance: 'endorsed' },
});
const event = candidateInteractionDraftSchema.parse({
  draftId: 'person_draft_event', normalizedDraft: '一次评审', sourceRole: 'owner_explicit',
  evidenceExcerpt: '一次评审。', decision: 'pending', sourceEvidence: [],
  payload: {
    eventKind: 'meeting', headline: '讨论验收标准', importanceOrTopic: '确定验收条件', uncertaintyNotes: ['时区未知'],
    occurredAt: {
      kind: 'conflict', raw: '上周三',
      alternatives: [{ label: 'explicit_date', value: '12月2日' }, { label: 'weekday_resolution', value: '12月3日' }],
    },
    duration: { kind: 'approximate', raw: '约半小时', qualifier: 'about' },
  },
});
function candidate(overrides: Partial<StoredPersonMemoryCandidate> = {}) {
  const value = parseStoredCandidate(JSON.stringify({
    candidateId, ownerUserId, requesterCatId: 'fixture-cat', sourceMessageRef: sourceRef, createdAt: 10,
    publication: { state: 'staged' }, state: 'staged', personDraft: { displayName: 'Atlas', privateAliases: ['Atlas'] },
    claimDrafts: [fact], remainingDraftIds: [fact.draftId], ...overrides,
  }));
  assert(value);
  return value;
}

test('F276 card preserves the owner-facing decision surface and renders only remaining drafts', () => {
  const current = candidate({
    replacesProposalId: captureCandidateIdSchema.parse('person_candidate_before'),
    interactionDraft: event,
  });
  const result = preflightPersonMemoryProposalCard(current, ownerDisplayName);
  assert(result.status === 'ready');
  assert.deepEqual(peopleProposalCardSchema.parse(result.card), result.card);
  assert.equal(result.card.meta.status, 'pending_approval');
  assert.equal(result.card.meta.envelopeRef, 'approval:F276:' + candidateId);
  assert.equal(
    result.card.bodyMarkdown,
    '1. **记住与当前工作相关的判断**\n   类型：共同创作者 判断 · 来源：共同创作者 明确陈述\n   原话：“质量门禁优先。”',
  );
  assert.equal(result.card.fields[2]?.value, '新卡审批前会撤回旧卡，并保留替换关联');
  assert.equal(result.estimatedTokens, countOrdinaryTokens(personMemoryProposalCardText(result.card)));
  assert.equal(result.maxTokens, 240);
});

test('F276 interaction evidence groups only matching fields and keeps private source details out of the card', () => {
  const transcript = '评审确认新增四个分界条件，并明确回滚后仍需重跑验收；'.repeat(11);
  const sourceBundle = personMemoryResolvedSourceBundleSchema.parse({
    sources: [{
      kind: 'owner_confirmed_transcript', sourceId: 'typed', ownerUserId, confirmationSourceRef: sourceRef,
      resolvedDigest: '1'.repeat(64), transcript, confirmationScope: 'transcript_accuracy',
    }],
    assertionBindings: ['uncertaintyNotes', 'headline', 'eventKind'].map((field) => ({
      sourceId: 'typed', role: field === 'uncertaintyNotes' ? 'user_assessment' : 'reported_fact',
      target: { kind: 'interaction', draftId: event.draftId, field },
    })),
  });
  const current = candidate({ claimDrafts: [], interactionDraft: event, remainingDraftIds: [event.draftId], sourceBundle });
  const informed = projectCandidateInteractionInformedEvidence(current, event.draftId);
  assert.equal(informed.length, 1);
  const [evidence] = informed;
  assert(evidence);
  assert.deepEqual(evidence.targetFields, ['eventKind', 'headline', 'uncertaintyNotes']);
  assert.deepEqual(evidence.assertionRoles, ['user_assessment', 'reported_fact']);
  assert.deepEqual(evidence.drillSourceRef, sourceRef);
  assert(countOrdinaryTokens(evidence.boundedExcerpt) <= 24);
  const card = buildPersonMemoryProposalCard(current, ownerDisplayName);
  assert.match(card.bodyMarkdown, /上周三（冲突：明确日期=12月2日 \/ 按星期推算=12月3日）/);
  assert.match(card.bodyMarkdown, /时长：约半小时/);
  assert.match(card.bodyMarkdown, /证据 1（事件类型、发生了什么、不确定项）\[owner_confirmed_transcript · user_assessment \/ reported_fact · transcript_accuracy\]/);
  assert(!card.bodyMarkdown.includes(transcript));
  assert(!card.bodyMarkdown.includes(sourceRef.messageId));

  const legacy = candidate({
    interactionDraft: { ...event, sourceEvidence: [{ sourceRef, evidenceExcerpt: '原记录确认标准。', supports: ['headline'] }] },
    remainingDraftIds: [event.draftId],
  });
  assert.match(buildPersonMemoryProposalCard(legacy, ownerDisplayName).bodyMarkdown, /证据 1（发生了什么）：“原记录确认标准。/);
});

test('F276 preflight preserves missing evidence, token budgets, and legacy issue paths', () => {
  const missing = preflightPersonMemoryProposalCard(
    candidate({ interactionDraft: event, remainingDraftIds: [event.draftId] }), ownerDisplayName,
  );
  assert(missing.status === 'blocked');
  assert.equal(missing.preflight.phase, 'informed_approval');
  assert.equal(missing.preflight.issues[0]?.path, 'interaction');

  const oversized = candidate({ claimDrafts: [{ ...fact, normalizedDraft: '理由，另有有效约束；'.repeat(75) }] });
  const blocked = preflightPersonMemoryProposalCard(oversized, ownerDisplayName);
  assert(blocked.status === 'blocked');
  assert.deepEqual(blocked.preflight.budget, {
    kind: 'candidate_card', maxTokens: 240,
    estimatedTokens: countOrdinaryTokens(personMemoryProposalCardText(buildPersonMemoryProposalCard(oversized, ownerDisplayName))),
  });

  const { draftId: _draftId, decision: _decision, ...claim } = fact;
  const result = createPeopleDispatchSchema(countOrdinaryTokens).safeParse({
    operation: 'people.propose',
    input: { person: { displayName: 'Atlas', privateAliases: ['Atlas'] }, claims: [
      { ...claim, evidenceExcerpt: '约束，证据。'.repeat(16) },
    ] },
  });
  assert(!result.success);
  const issues = result.error.issues;
  const preview = proposalSchemaPreflight(issues);
  assert.equal(preview?.issues[0]?.path, 'claims');
  assert.deepEqual(preview?.budget, { kind: 'evidence_excerpt', maxTokens: 24 });
  assert.equal(proposalSchemaPreflight([
    ...issues, { code: 'custom', path: ['input', 'person'], message: 'unknown validation failure' },
  ]), null);
});
