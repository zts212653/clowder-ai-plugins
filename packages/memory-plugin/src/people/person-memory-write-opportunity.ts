import {
  type MemoryPeopleOpportunityPort,
  type PeopleOpportunityBindingRequest,
  type PeopleOpportunityDisposition,
  type WriteOpportunityLineageV1,
  peopleOpportunityBindingSchema,
  peopleOpportunityDispositionResultSchema,
  writeOpportunityLineageV1Schema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';

export type OpportunityError = { error: string; reason?: string };

export async function admitPeopleOpportunity(
  native: MemoryPeopleOpportunityPort | undefined,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent'>,
  caller: { userId: string; catId: string; threadId: string; invocationId: string },
  input: PeopleOpportunityBindingRequest,
) {
  if (!native)
    return input.ref ? { error: 'write_opportunity_disposition_unavailable' } : { status: 'absent' as const };
  const binding = peopleOpportunityBindingSchema.parse(await native.bindOpportunity(input));
  await source.assertCurrent();
  if (binding.status === 'rejected') {
    const { reason } = binding;
    const unavailable =
      reason === 'write_opportunity_terminal_ledger_unavailable' ||
      (input.kind === 'defer' && reason === 'write_opportunity_durable_authority_unavailable');
    return {
      error: unavailable ? 'write_opportunity_disposition_unavailable' : 'write_opportunity_ref_rejected',
      reason,
    };
  }
  if (binding.status === 'absent')
    return input.ref ? { error: 'write_opportunity_ref_rejected', reason: 'unknown_opportunity' } : binding;
  const { record, recordedAt } = binding;
  if (!input.ref) return { error: 'write_opportunity_ref_rejected', reason: 'write_opportunity_ref_required' };
  if (
    record.ownerUserId !== caller.userId ||
    record.invocationId !== caller.invocationId ||
    record.threadId !== caller.threadId ||
    record.consumerCatId !== caller.catId ||
    record.opportunityId !== input.ref.opportunityId ||
    record.dedupeLineage !== input.ref.dedupeLineage ||
    record.generation !== input.ref.generation
  )
    return { error: 'write_opportunity_ref_rejected', reason: 'lineage_mismatch' };
  if (recordedAt < record.presentedAt || recordedAt >= record.expiresAt)
    return {
      error: input.kind === 'defer' ? 'write_opportunity_ref_rejected' : 'write_opportunity_disposition_rejected',
      reason: 'disposition_lineage_mismatch',
    };
  const lineage: WriteOpportunityLineageV1 = writeOpportunityLineageV1Schema.parse({
    reflexId: record.reflexId,
    reflexVersion: record.reflexVersion,
    opportunityId: record.opportunityId,
    dedupeLineage: record.dedupeLineage,
    generation: record.generation,
  });
  return { ...binding, lineage };
}

export async function recordPeopleOpportunity(
  native: MemoryPeopleOpportunityPort,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent'>,
  input: PeopleOpportunityDisposition,
): Promise<OpportunityError | null> {
  await source.assertCurrent();
  const result = peopleOpportunityDispositionResultSchema.parse(await native.recordOpportunityDisposition(input));
  await source.assertCurrent();
  switch (result.status) {
    case 'recorded':
      return null;
    case 'generation_conflict':
      return { error: 'write_opportunity_generation_conflict' };
    case 'authority_unavailable':
      return { error: 'write_opportunity_terminal_authority_unavailable' };
    case 'ledger_unavailable':
      return {
        error: 'write_opportunity_disposition_unavailable',
        reason: 'write_opportunity_terminal_ledger_unavailable',
      };
    case 'disposition_rejected':
      return { error: 'write_opportunity_disposition_rejected', reason: result.reason };
  }
}
