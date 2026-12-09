import type { EntityConflictContext, EntityConflictResolutionRequest } from '@clowder-ai/plugin-memory-contract/entity';
import type { EntitySurfaceConflictDetails } from './entity-registry-mutation.js';
import type { EntityMutationContext, EntityRecord } from './registry-types.js';

export interface EntityMentionMutation {
  incoming: EntityRecord;
  context: EntityMutationContext;
  resolution?: EntityConflictResolutionRequest;
}

export interface EntityMentionProjectionScope {
  entityIds?: string[];
  docAnchors?: string[];
}

export interface EntityMentionProjection {
  sourceRevision: number;
  entityIds: string[];
}

export interface EntityMentionCheckpoint {
  busy: number;
  log: number;
  checkpointed: number;
}

export interface EntityMentionStageJob {
  kind: 'stage';
  databasePath: string;
  stagingPath: string;
  mutation: EntityMentionMutation;
}

export interface EntityMentionCheckpointJob {
  kind: 'checkpoint';
  databasePath: string;
}

export type EntityMentionProcessJob = EntityMentionStageJob | EntityMentionCheckpointJob;

type EntityMentionProcessFailure =
  | { ok: false; kind: 'stale'; conflict: EntityConflictContext | null }
  | { ok: false; kind: 'invalid'; message: string; conflict: EntityConflictContext }
  | { ok: false; kind: 'surface'; conflict: EntitySurfaceConflictDetails }
  | { ok: false; kind: 'unexpected'; message: string };

export type EntityMentionProcessReply =
  | { ok: true; result: EntityMentionProjection | EntityMentionCheckpoint }
  | EntityMentionProcessFailure;
