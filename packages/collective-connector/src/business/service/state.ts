import { collectiveProjectArtifactReferenceSchema } from '../contracts/types/collective-project-artifact.js';
import {
  collectiveMaterialPublicationSchema,
  collectiveMaterialRecordSchema,
} from '../contracts/types/collective-material.js';
import {
  type CollectiveEventEnvelope,
  collectiveArtifactPublicationRecordSchema,
  collectiveArtifactRecordSchema,
  collectiveBindingVoteRecordSchema,
  collectiveChannelIdSchema,
  collectiveDecisionRecordSchema,
  collectiveEventEnvelopeSchema,
  collectiveParticipationDeclarationSchema,
  collectiveRoadmapRecordSchema,
  collectiveVoteRecordSchema,
  collectiveWorkPolicySchema,
  collectiveWorkRecordSchema,
  collectiveLegacyWorkResultFileBindingV1Schema,
  collectiveWorkResultFileV2Schema,
  collectiveWorkResultMediaTypeForFileName,
} from '../contracts/index.js';
import { z } from 'zod';
import { messageAttachmentRecordSchema } from './message-attachment-state.js';
import {
  collectiveDraftRecordSchema,
  collectiveReadPositionSchema,
} from '../contracts/types/collective-message-state.js';

import { CollectiveServiceError } from './errors.js';
import { provenEventLocation } from './event-location.js';
import { channelRecordKey } from './channel-authority.js';
import { humanAuthAttemptSchema, humanAuthBindingSchema, humanAuthCompletionSchema } from './human-auth-state.js';
import { membershipSchema } from './membership-state.js';
import { v1State } from './v1-model.js';
import { reactionRecordSchema } from './reaction-state.js';

export type { HumanAuthIntent } from './human-auth-state.js';

import type { ServiceState } from './service-records.js';

export type * from './service-records.js';

const humanSchema = z
  .object({
    humanId: z.string(),
    displayName: z.string(),
    avatarUrl: z.string().url().optional(),
    createdAt: z.string().datetime(),
  })
  .strict();

const sessionSchema = z
  .object({
    sessionId: z.string(),
    humanId: z.string(),
    tokenDigest: z.string(),
    createdAt: z.string().datetime(),
  })
  .strict();

const collectiveSchema = z
  .object({
    collectiveId: z.string(),
    name: z.string(),
    createdByHumanId: z.string(),
    createdAt: z.string().datetime(),
  })
  .strict();

const channelRecordSchema = z
  .object({
    v: z.literal(1),
    collectiveId: z.string(),
    channelId: collectiveChannelIdSchema,
    visibility: z.literal('public'),
    createdByHumanId: z.string(),
    createdAt: z.string().datetime(),
    revision: z.literal(1),
    createdVia: z.enum(['bootstrap', 'migration', 'human']),
    clientOperationId: z.string().trim().min(8).max(160).optional(),
  })
  .strict();

const inviteSchema = z
  .object({
    inviteId: z.string(),
    collectiveId: z.string(),
    tokenDigest: z.string(),
    expiresAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    createdByHumanId: z.string().optional(),
    consumedAt: z.string().datetime().optional(),
    revokedAt: z.string().datetime().optional(),
  })
  .strict();

const pairingIntentSchema = z
  .object({
    pairingIntentId: z.string(),
    collectiveId: z.string(),
    createdByHumanId: z.string(),
    hostOrigin: z.string().url(),
    nonceDigest: z.string(),
    expiresAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    consumedAt: z.string().datetime().optional(),
  })
  .strict();

const connectionSchema = z
  .object({
    connectionId: z.string(),
    collectiveId: z.string(),
    endpointId: z.string(),
    endpointLabel: z.string(),
    credentialDigest: z.string(),
    custodyRecoveryDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    authorizedHumanId: z.string().optional(),
    status: z.enum(['connected', 'revoked']),
    revocationReason: z
      .enum(['owner_revoked', 'self_revoked', 'identity_rebind_required', 'membership_left'])
      .optional(),
    lastDeliveredSequence: z.number().int().nonnegative().default(0),
    lastAckedSequence: z.number().int().nonnegative(),
    createdAt: z.string().datetime(),
    revokedAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((connection, context) => {
    if (connection.status === 'connected' && !connection.authorizedHumanId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorizedHumanId'],
        message: 'Connected endpoint authority must be bound to one Human',
      });
    }
    if (connection.status === 'revoked' && (!connection.revokedAt || !connection.revocationReason)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['revokedAt'],
        message: 'Revoked endpoint authority requires a timestamp and reason',
      });
    }
  });

const bootstrapSchema = z
  .object({
    tokenDigest: z.string(),
    expiresAt: z.string().datetime(),
    consumedAt: z.string().datetime().optional(),
    ownerHumanId: z.string().optional(),
  })
  .strict();

const collaborationOperationReceiptSchema = z
  .object({
    actorScope: z.string().min(1).max(320),
    fingerprint: z.string().min(1).max(64_000),
    resourceKind: z.enum([
      'work',
      'roadmap',
      'vote',
      'binding_vote',
      'reaction',
      'artifact',
      'material',
      'project_artifact',
    ]),
    resourceId: z.string().min(1).max(160),
    revision: z.number().int().positive(),
    recordedAt: z.string().datetime(),
  })
  .strict();

const workResultFileRecordFields = {
  collectiveId: z.string(),
  workId: z.string().startsWith('work_'),
  resultEventId: z.string().startsWith('evt_'),
  resultRevision: z.number().int().positive(),
  assignmentEventId: z.string().startsWith('evt_'),
  connectionId: z.string().startsWith('con_'),
  humanId: z.string().startsWith('human_'),
  catId: z.string().trim().min(1).max(120),
  createdAt: z.string().datetime(),
};
const workResultFileRecordSchema = z
  .discriminatedUnion('v', [
    collectiveLegacyWorkResultFileBindingV1Schema.extend(workResultFileRecordFields).strict(),
    collectiveWorkResultFileV2Schema.extend(workResultFileRecordFields).strict(),
  ])
  .refine((record) => record.mediaType === collectiveWorkResultMediaTypeForFileName(record.fileName), {
    message: 'Work result file name and media type do not match',
  });

const serviceStateV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    serviceInstanceId: z.string(),
    createdAt: z.string().datetime(),
    bootstrap: bootstrapSchema,
    humans: z.record(z.string(), humanSchema),
    sessions: z.record(z.string(), sessionSchema),
    humanAuthBindings: z.record(z.string(), humanAuthBindingSchema),
    humanAuthAttempts: z.record(z.string(), humanAuthAttemptSchema),
    humanAuthCompletions: z.record(z.string(), humanAuthCompletionSchema),
    collectives: z.record(z.string(), collectiveSchema),
    channels: z.record(z.string(), channelRecordSchema).default({}),
    v1Sessions: v1State.optional(),
    memberships: z.record(z.string(), membershipSchema),
    invites: z.record(z.string(), inviteSchema),
    pairingIntents: z.record(z.string(), pairingIntentSchema),
    connections: z.record(z.string(), connectionSchema),
    events: z.record(z.string(), z.array(collectiveEventEnvelopeSchema)),
    messageAttachments: z.record(z.string(), messageAttachmentRecordSchema).default({}),
    composerDrafts: z.record(z.string(), collectiveDraftRecordSchema).default({}),
    readPositions: z.record(z.string(), collectiveReadPositionSchema).default({}),
    participations: z
      .record(
        z.string(),
        collectiveParticipationDeclarationSchema.innerType().extend({
          publishedAt: z.string().datetime(),
          workPolicy: collectiveWorkPolicySchema.optional(),
          scopeStarts: z.record(z.string(), z.number().int().positive()).optional(),
        }),
      )
      .default({}),
    materialPublications: z.record(z.string(), collectiveMaterialPublicationSchema).default({}),
    materials: z.record(z.string(), collectiveMaterialRecordSchema).default({}),
    works: z.record(z.string(), collectiveWorkRecordSchema).default({}),
    artifacts: z.record(z.string(), collectiveArtifactRecordSchema).default({}),
    artifactPublications: z.record(z.string(), collectiveArtifactPublicationRecordSchema).default({}),
    projectArtifactReferences: z.record(z.string(), collectiveProjectArtifactReferenceSchema).default({}),
    roadmaps: z.record(z.string(), collectiveRoadmapRecordSchema).default({}),
    votes: z.record(z.string(), collectiveVoteRecordSchema).default({}),
    bindingVotes: z.record(z.string(), collectiveBindingVoteRecordSchema).default({}),
    decisions: z.record(z.string(), collectiveDecisionRecordSchema).default({}),
    reactions: z.record(z.string(), reactionRecordSchema).default({}),
    workResultFiles: z.record(z.string(), workResultFileRecordSchema).default({}),
    collaborationOperations: z.record(z.string(), collaborationOperationReceiptSchema).default({}),
    legacyEvents: z.record(z.string(), z.array(z.unknown())),
    clientEventIndex: z.record(z.string(), z.string()),
  })
  .strict();

const serviceStateV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    serviceInstanceId: z.string(),
    createdAt: z.string().datetime(),
    bootstrap: bootstrapSchema,
    humans: z.record(z.string(), humanSchema),
    sessions: z.record(z.string(), sessionSchema),
    collectives: z.record(z.string(), collectiveSchema),
    memberships: z.record(z.string(), membershipSchema),
    invites: z.record(z.string(), inviteSchema),
    pairingIntents: z.record(z.string(), pairingIntentSchema),
    connections: z.record(
      z.string(),
      z
        .object({
          connectionId: z.string(),
          collectiveId: z.string(),
          endpointId: z.string(),
          endpointLabel: z.string(),
          credentialDigest: z.string(),
          status: z.enum(['connected', 'revoked']),
          lastDeliveredSequence: z.number().int().nonnegative().default(0),
          lastAckedSequence: z.number().int().nonnegative(),
          createdAt: z.string().datetime(),
          revokedAt: z.string().datetime().optional(),
        })
        .strict(),
    ),
    events: z.record(z.string(), z.array(z.unknown())),
    clientEventIndex: z.record(z.string(), z.string()),
  })
  .strict();

export function parseServiceState(value: unknown): ServiceState {
  return serviceStateV2Schema.parse(value) as ServiceState;
}

export function migrateServiceState(value: unknown): { readonly state: ServiceState; readonly migrated: boolean } {
  const version = readSchemaVersion(value);
  if (version === 2) return migrateChannels(migrateProvenLocations(parseServiceState(value)));
  const legacy = serviceStateV1Schema.parse(value);
  const migratedEvents: Record<string, CollectiveEventEnvelope[]> = {};
  for (const [collectiveId, events] of Object.entries(legacy.events)) {
    const canonical: CollectiveEventEnvelope[] = [];
    const unmigratable: unknown[] = [];
    for (const event of events) {
      const migratedEvent = migrateLegacyEvent(event);
      if (migratedEvent) canonical.push(migratedEvent);
      else unmigratable.push(event);
    }
    if (unmigratable.length > 0) {
      throw new CollectiveServiceError(
        'STATE_MIGRATION_REQUIRED',
        `Collective ${collectiveId} contains ${unmigratable.length} legacy event(s) whose identity cannot be migrated without changing canonical order; repair or export the v1 state before upgrading`,
        409,
      );
    }
    migratedEvents[collectiveId] = canonical;
  }
  const migrated: ServiceState = {
    schemaVersion: 2,
    serviceInstanceId: legacy.serviceInstanceId,
    createdAt: legacy.createdAt,
    bootstrap: legacy.bootstrap,
    humans: legacy.humans,
    sessions: legacy.sessions,
    humanAuthBindings: {},
    humanAuthAttempts: {},
    humanAuthCompletions: {},
    collectives: legacy.collectives,
    channels: {},
    memberships: legacy.memberships,
    invites: legacy.invites,
    pairingIntents: legacy.pairingIntents,
    connections: Object.fromEntries(
      Object.entries(legacy.connections).map(([connectionId, connection]) => [
        connectionId,
        {
          ...connection,
          status: 'revoked' as const,
          revokedAt: connection.revokedAt ?? connection.createdAt,
          revocationReason: 'identity_rebind_required' as const,
        },
      ]),
    ),
    events: migratedEvents,
    messageAttachments: {},
    composerDrafts: {},
    readPositions: {},
    participations: {},
    materialPublications: {},
    materials: {},
    works: {},
    artifacts: {},
    artifactPublications: {},
    projectArtifactReferences: {},
    roadmaps: {},
    votes: {},
    bindingVotes: {},
    decisions: {},
    reactions: {},
    workResultFiles: {},
    collaborationOperations: {},
    legacyEvents: {},
    clientEventIndex: rebuildClientEventIndex(migratedEvents),
  };
  const canonical = migrateChannels(migrateProvenLocations(parseServiceState(migrated)));
  return { state: canonical.state, migrated: true };
}

function migrateChannels(input: { state: ServiceState; migrated: boolean }) {
  const channels = { ...input.state.channels };
  let migrated = input.migrated;
  for (const collective of Object.values(input.state.collectives)) {
    const discovered = new Map<string, { createdAt: string; createdByHumanId: string }>();
    discovered.set('general', {
      createdAt: collective.createdAt,
      createdByHumanId: collective.createdByHumanId,
    });
    for (const event of input.state.events[collective.collectiveId] ?? []) {
      const channelId = provenEventLocation(input.state.events[collective.collectiveId] ?? [], event)?.channelId;
      if (!channelId || discovered.has(channelId)) continue;
      discovered.set(channelId, {
        createdAt: event.acceptedAt,
        createdByHumanId: event.actor.kind === 'human' ? event.actor.humanId : event.actor.human.humanId,
      });
    }
    for (const participation of Object.values(input.state.participations)) {
      if (participation.collectiveId !== collective.collectiveId) continue;
      const owner = input.state.connections[participation.connectionId]?.authorizedHumanId ?? collective.createdByHumanId;
      for (const channelId of participation.agents.flatMap((agent) => agent.channelIds)) {
        if (!discovered.has(channelId)) {
          discovered.set(channelId, { createdAt: participation.publishedAt, createdByHumanId: owner });
        }
      }
    }
    const existingIds = new Set(
      Object.values(channels)
        .filter((channel) => channel.collectiveId === collective.collectiveId)
        .map((channel) => channel.channelId),
    );
    for (const [channelId, origin] of discovered) {
      if (existingIds.has(channelId)) continue;
      channels[channelRecordKey(collective.collectiveId, channelId)] = {
        v: 1,
        collectiveId: collective.collectiveId,
        channelId,
        visibility: 'public',
        createdByHumanId: origin.createdByHumanId,
        createdAt: origin.createdAt,
        revision: 1,
        createdVia: 'migration',
      };
      migrated = true;
    }
  }
  return { state: { ...input.state, channels }, migrated };
}

function migrateProvenLocations(state: ServiceState): { state: ServiceState; migrated: boolean } {
  let migrated = false;
  const events = Object.fromEntries(
    Object.entries(state.events).map(([collectiveId, history]) => [
      collectiveId,
      history.map((event) => {
        const result = migrateProvenEvent(history, event);
        if (result.migrated) migrated = true;
        return result.event;
      }),
    ]),
  );
  return { state: { ...state, events }, migrated };
}

function migrateProvenEvent(history: readonly CollectiveEventEnvelope[], event: CollectiveEventEnvelope) {
  const location = event.location ?? provenEventLocation(history, event);
  if (!location) return { event, migrated: false };
  const recipient =
    event.recipient ??
    (event.target.kind === 'human'
      ? event.target
      : event.target.kind === 'channel' || event.target.kind === 'message'
        ? { kind: 'channel' as const }
        : undefined);
  if (event.location && (event.recipient || !recipient)) return { event, migrated: false };
  return { event: { ...event, location, ...(recipient ? { recipient } : {}) }, migrated: true };
}

export function membershipKey(collectiveId: string, humanId: string): string {
  return `${collectiveId}:${humanId}`;
}

function readSchemaVersion(value: unknown): number | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const version = (value as Record<string, unknown>).schemaVersion;
  return typeof version === 'number' ? version : undefined;
}

function migrateLegacyEvent(value: unknown): CollectiveEventEnvelope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const event = value as Record<string, unknown>;
  const actor = event.actor;
  const target = event.target;
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return undefined;
  if ((actor as Record<string, unknown>).kind !== 'human') return undefined;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return undefined;
  const targetRecord = target as Record<string, unknown>;
  const migratedTarget =
    targetRecord.kind === 'channel' && typeof targetRecord.id === 'string'
      ? { kind: 'channel' as const, channelId: targetRecord.id }
      : targetRecord.kind === 'message' && typeof targetRecord.id === 'string'
        ? { kind: 'message' as const, eventId: targetRecord.id }
        : undefined;
  if (!migratedTarget) return undefined;
  const parsed = collectiveEventEnvelopeSchema.safeParse({ ...event, actor, target: migratedTarget });
  return parsed.success ? parsed.data : undefined;
}

function rebuildClientEventIndex(events: Record<string, CollectiveEventEnvelope[]>): Record<string, string> {
  const index: Record<string, string> = {};
  for (const [collectiveId, collectiveEvents] of Object.entries(events)) {
    for (const event of collectiveEvents) {
      const actorScope =
        event.actor.kind === 'human'
          ? `human:${event.actor.humanId}`
          : `connection:${event.actor.provenance.connectionId}`;
      index[`${collectiveId}:${actorScope}:${event.clientEventId}`] = event.eventId;
    }
  }
  return index;
}
