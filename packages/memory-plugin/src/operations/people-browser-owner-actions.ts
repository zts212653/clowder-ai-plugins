import { createHash } from 'node:crypto';
import {
  type BrowserOwnerActionCommand,
  type InteractionEvent,
  type MemoryPeopleBrowserOwnerActionStore,
  type MemoryPeopleLegacyReadPort,
  type OwnerMemoryActionEvidence,
  type PeopleBrowserOwnerActionCommit,
  type PeopleBrowserOwnerActionReceipt,
  type PeopleBrowserOwnerActionTarget,
  type PersonClaimVersion,
  interactionEventIdSchema,
  interactionEventSchema,
  memoryPeopleOwnerMessageResultSchema,
  peopleBrowserOwnerActionCommitResultSchema,
  peopleBrowserOwnerActionEvidenceResultSchema,
  peopleBrowserOwnerActionReplayResultSchema,
  peopleBrowserOwnerActionScopeSchema,
  peopleBrowserOwnerActionTargetSchema,
  personClaimIdSchema,
  personClaimVersionSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { PersonMemoryOwnerSourceReader } from '../people/PersonMemoryOwnerSourceReader.js';
import {
  ownerMemoryDigest,
  personClaimOwnerRevision,
  personInteractionOwnerRevision,
} from '../people/person-memory-owner-revision.js';
import { storedOwnerActionTime } from '../people/person-memory-owner-source-provenance.js';
import { parseClaim, parseEvent, parseRelationship } from '../people/person-memory-records.js';

const missing = { error: 'not_available' } as const;
const stale = { error: 'stale_revision' } as const;
const unavailable = { error: 'mutation_unavailable' } as const;

type Change = PeopleBrowserOwnerActionCommit['target'];
type Target =
  | { kind: 'claim'; raw: string; record: PersonClaimVersion }
  | { kind: 'event'; raw: string; relationshipRaw: string; record: InteractionEvent };

function selectTarget(command: BrowserOwnerActionCommand, ownerUserId: string, target: PeopleBrowserOwnerActionTarget) {
  if (command.action === 'amend_event') {
    if (target?.kind !== 'event') return missing;
    const event = parseEvent(target.raw);
    if (!event || event.ownerUserId !== ownerUserId || event.eventId !== command.eventId) return missing;
    if (personInteractionOwnerRevision(event) !== command.expectedRevision) return stale;
    if (event.status !== 'active') return missing;
    const relationship = parseRelationship(target.relationshipRaw);
    if (
      !relationship ||
      relationship.ownerUserId !== ownerUserId ||
      relationship.personId !== command.personId ||
      relationship.relationshipId !== event.relationshipId
    )
      return missing;
    return { ...target, record: event } satisfies Target;
  }
  if (target?.kind !== 'claim') return missing;
  const claim = parseClaim(target.raw);
  if (
    !claim ||
    claim.ownerUserId !== ownerUserId ||
    claim.personId !== command.personId ||
    claim.claimId !== command.claimId
  )
    return missing;
  if (personClaimOwnerRevision(claim) !== command.expectedRevision) return stale;
  if (claim.status !== 'current' && (command.action !== 'correct_claim' || claim.status !== 'retired')) return missing;
  return { ...target, record: claim } satisfies Target;
}

function changeFor(
  command: BrowserOwnerActionCommand,
  ownerUserId: string,
  target: Target,
  evidence: OwnerMemoryActionEvidence,
): Change {
  const hash = createHash('sha256')
    .update(ownerUserId)
    .update('\0')
    .update(command.personId)
    .update('\0')
    .update(command.action)
    .update('\0')
    .update(command.requestId)
    .digest('hex')
    .slice(0, 40);
  const recordedAt = evidence.issuedAt;
  const materializedBy = evidence;
  if (command.action === 'amend_event' && target.kind === 'event') {
    const event = target.record;
    return {
      kind: target.kind,
      expectedRaw: target.raw,
      expectedRelationshipRaw: target.relationshipRaw,
      superseded: { ...event, status: 'superseded' },
      successor: interactionEventSchema.parse({
        eventId: interactionEventIdSchema.parse('person_event_owner_action_' + hash),
        relationshipId: event.relationshipId,
        ownerUserId,
        ...command.payload,
        recordedAt,
        sourceRefs: [],
        materializedBy,
        amendsEventId: event.eventId,
        status: 'active',
      }),
    };
  }
  if (target.kind !== 'claim' || command.action === 'amend_event')
    throw new Error('Invalid browser Owner action target');
  const claim = target.record;
  const claimId = personClaimIdSchema.parse('person_claim_owner_action_' + hash);
  const { typedProvenance: _typedProvenance, validTo: _validTo, ...base } = claim;
  const successor =
    command.action === 'retire_claim'
      ? { ...base, status: 'retired', validTo: recordedAt }
      : { personId: command.personId, ownerUserId, payload: command.payload, status: 'current' };
  return {
    kind: target.kind,
    expectedRaw: target.raw,
    superseded: claim.status === 'current' ? { ...claim, status: 'superseded', validTo: recordedAt } : null,
    successor: personClaimVersionSchema.parse({
      ...successor,
      claimId,
      recordedAt,
      sourceRefs: [],
      materializedBy,
      supersedesClaimId: claim.claimId,
    }),
  };
}

function projectReceipt(
  receipt: PeopleBrowserOwnerActionReceipt,
  outcome: 'applied' | 'replayed',
  command: BrowserOwnerActionCommand,
  ownerUserId: string,
  requestDigest: string,
) {
  if (
    receipt.ownerUserId !== ownerUserId ||
    receipt.requestId !== command.requestId ||
    receipt.requestDigest !== requestDigest ||
    receipt.action !== command.action
  )
    return unavailable;
  return { action: receipt.action, outcome, itemId: receipt.itemId, revision: receipt.revision };
}

export function createPeopleBrowserOwnerAction(
  host: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryPeopleBrowserOwnerActionStore,
  configuredOwner: string | undefined,
  readPort?: Pick<MemoryPeopleLegacyReadPort, 'readOwnerMessage' | 'readOwnerArtifact'>,
) {
  const readSource = new PersonMemoryOwnerSourceReader({
    async readOwnerMessage(input) {
      return readPort?.readOwnerMessage
        ? memoryPeopleOwnerMessageResultSchema.parse(await readPort.readOwnerMessage(input))
        : { status: 'unavailable', reason: 'thread_unavailable' };
    },
    readOwnerArtifact: readPort?.readOwnerArtifact?.bind(readPort),
  });

  return async (input: unknown) => {
    const scope = peopleBrowserOwnerActionScopeSchema.parse(input);
    const command = scope.input;
    const { userId: ownerUserId, viewer, privateOwnerAccess } = await host.caller();
    if (viewer.type !== 'user' || !privateOwnerAccess || ownerUserId !== configuredOwner) return missing;
    await host.assertCurrent();

    const requestDigest = ownerMemoryDigest('f276-owner-action-request-v1', { ownerUserId, command });
    const request = { scope, requestDigest };
    const replay = peopleBrowserOwnerActionReplayResultSchema.parse(await native.readBrowserOwnerActionReplay(request));
    await host.assertCurrent();
    if (replay.outcome === 'idempotency_conflict') return { error: replay.outcome } as const;
    if (replay.outcome === 'replayed')
      return projectReceipt(replay.receipt, replay.outcome, command, ownerUserId, requestDigest);

    const snapshot = peopleBrowserOwnerActionTargetSchema.parse(await native.readBrowserOwnerActionTarget(scope));
    await host.assertCurrent();
    const target = selectTarget(command, ownerUserId, snapshot);
    if ('error' in target) return target;
    const source = await readSource.read(ownerUserId, target.record);
    await host.assertCurrent();
    const sourceState = source.status === 'ready' ? 'live' : 'unavailable_erasure_only';
    if (sourceState !== 'live' && command.action !== 'retire_claim') return { error: 'source_unavailable' } as const;

    const evidence = peopleBrowserOwnerActionEvidenceResultSchema.parse(
      await native.issueBrowserOwnerActionEvidence({
        ...request,
        targetRaw: target.raw,
        sourceState,
      }),
    );
    await host.assertCurrent();
    if ('error' in evidence) return evidence;
    const itemId = command.action === 'amend_event' ? command.eventId : command.claimId;
    const statement = command.action === 'retire_claim' ? { intent: command.action } : command.payload;
    if (
      storedOwnerActionTime(ownerUserId, evidence, itemId) === null ||
      evidence.action !== command.action ||
      evidence.requestId !== command.requestId ||
      evidence.requestDigest !== requestDigest ||
      evidence.sourceState !== sourceState ||
      evidence.statementDigest !== ownerMemoryDigest('f276-owner-action-statement-v1', statement) ||
      evidence.target.itemKind !== target.kind ||
      evidence.target.personId !== command.personId ||
      evidence.target.expectedRevision !== command.expectedRevision
    )
      return unavailable;

    const change = changeFor(command, ownerUserId, target, evidence);
    const receipt: PeopleBrowserOwnerActionReceipt = {
      v: 1,
      ownerUserId,
      requestId: command.requestId,
      requestDigest,
      action: command.action,
      itemId: change.kind === 'claim' ? change.successor.claimId : change.successor.eventId,
      revision:
        change.kind === 'claim'
          ? personClaimOwnerRevision(change.successor)
          : personInteractionOwnerRevision(change.successor),
      completedAt: evidence.issuedAt,
    };
    const committed = peopleBrowserOwnerActionCommitResultSchema.parse(
      await native.commitBrowserOwnerAction({
        ...request,
        evidenceDigest: evidence.evidenceDigest,
        target: change,
        receipt,
      }),
    );
    await host.assertCurrent();
    if (!('receipt' in committed)) return { error: committed.outcome } as const;
    return projectReceipt(committed.receipt, committed.outcome, command, ownerUserId, requestDigest);
  };
}
