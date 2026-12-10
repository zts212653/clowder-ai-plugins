import type { PluginActionHandler } from '@clowder-ai/plugin-sdk';
import {
  entityProposalReadDispatchSchema,
  type ProjectableMemoryApproval,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type Database from 'better-sqlite3';
import { normalizeCandidatePhrase } from '../people/people-registered-target.js';

type Proposal = Extract<ProjectableMemoryApproval, { featureId: 'F260' }>['proposal'];
type OwnedRead = NonNullable<Parameters<PluginActionHandler>[1]> & { browserAuthority?: 'session' | 'confirmed' };

export function createWorkerEntityProposalRead(db: Database.Database) {
  const proposalsByEntity = db.prepare<[string, string], string>(`
    SELECT proposal_json FROM memory_entity_proposals
    WHERE owner_user_id=? AND json_extract(proposal_json, '$.entityId')=?
    ORDER BY created_at DESC, (decided_at IS NOT NULL), decided_at DESC, id DESC LIMIT 100
  `).pluck();
  const proposalsByState = db.prepare<[string, string], string>(`
    SELECT proposal_json FROM memory_entity_proposals
    WHERE owner_user_id=? AND json_extract(proposal_json, '$.status')=?
  `).pluck();
  const proposalOf = (json: string): Proposal => JSON.parse(json);
  return async (value: unknown, actor?: OwnedRead, ownerContext?: Parameters<PluginActionHandler>[2]) => {
    const command = entityProposalReadDispatchSchema.parse(value);
    if (actor && (actor.catId !== 'user' || (ownerContext && ownerContext.userId !== actor.userId)))
      throw new Error('Entity proposal owner access denied');
    if (!ownerContext && actor?.ownerAuthProvenance !== 'strict' && !actor?.browserAuthority)
      throw new Error('Entity proposal owner access denied');
    const owner = ownerContext ?? actor;
    if (!owner) throw new Error('Entity proposal owner access denied');
    await owner.assertCurrent();
    if (command.operation === 'entity.proposals.by_target') {
      return proposalsByEntity.all(owner.userId, command.input.entityId).map((row) => {
        const p = proposalOf(row);
        return {
          proposalId: p.proposalId,
          status: p.status,
          suggestedPatch: {
            entityType: p.entityType, canonicalName: p.canonicalName, aliases: p.aliases,
            stance: p.stance, visibilityScope: p.visibilityScope,
          },
          rationale: p.rationale,
          sourceCatId: p.sourceCatId,
          sourceThreadId: p.sourceThreadId,
          createdAt: p.createdAt,
          decisionEndpointBase: '/api/entity-proposals' as const,
          approvalState: p.publication?.state ?? 'legacy_unanchored',
          ...(p.publication?.state === 'anchored' ? { approvalCardRef: p.publication.envelope.approvalCardRef } : {}),
          ...(p.rejectionReason ? { rejectionReason: p.rejectionReason } : {}),
        };
      });
    }
    const { phrase, state } = command.input;
    const subject = normalizeCandidatePhrase(phrase);
    if (!subject) return { proposalId: null };
    const proposal = proposalsByState.all(owner.userId, state).map(proposalOf)
      .filter((p) =>
        (p.visibilityScope === 'workspace' || p.visibilityScope === 'private:' + owner.userId) &&
        [p.canonicalName, ...p.aliases].some((alias) => normalizeCandidatePhrase(alias) === subject),
      )
      .sort((left, right) => right.createdAt - left.createdAt || left.proposalId.localeCompare(right.proposalId))[0];
    return { proposalId: proposal?.proposalId ?? null };
  };
}