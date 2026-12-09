import { createHash } from 'node:crypto';
import { entityDispatchSchema, type EntityMemoryOwnerAction } from '@clowder-ai/plugin-memory-contract/entity';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import { EntityMemoryLifecycleStore } from '../entity/EntityMemoryLifecycleStore.js';
import { EntitySurfaceConflictError, type StoredEntityRecord, entitySourceRevision } from '../entity/EntityRegistry.js';
import { isEntityVisibleToUser } from '../entity/entity-conflict-resolution.js';
import {
  importLegacyEntityOwnerReceipts,
  legacyEntityOwnerRequestDigest,
  openEntityOwnerRequests,
} from '../entity/entity-owner-receipts.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

function withRevision(entity: StoredEntityRecord) {
  return { ...entity, revision: entitySourceRevision(entity) };
}

export function createEntityDispatch(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent' | 'canReadThread'>,
  owner?: {
    userId: string | undefined;
    messaging: Pick<ModulePluginHostShape['messaging'], 'get'> | undefined;
    legacyActionExportRoot?: string;
  },
) {
  const { db } = storage;
  const entities = new EntityMemoryLifecycleStore(db);
  let requests: ReturnType<typeof openEntityOwnerRequests> | undefined;
  let importedLegacyReceipts = false;
  function mutate(ownerUserId: string, entityId: string, command: EntityMemoryOwnerAction, updatedAt: number) {
    const input = { ownerUserId, entityId, updatedAt, requestId: command.requestId, expectedRevision: command.expectedRevision };
    if (command.action === 'correct') return entities.correct({ ...input, patch: command.patch });
    return command.action === 'retire' ? entities.retire(input) : entities.hardForget(input);
  }

  return async (value: unknown, browserConfirmed = false) => {
    const request = entityDispatchSchema.parse(value);
    const { userId: ownerUserId, viewer, privateOwnerAccess } = await source.caller();
    if (viewer.type !== 'user') throw new Error('entity_owner_scope_required');
    const visible = (entity: StoredEntityRecord) => isEntityVisibleToUser(entity.visibilityScope, ownerUserId);
    switch (request.operation) {
      case 'entity.list':
        return entities.list().filter(visible).map(withRevision);
      case 'entity.get': {
        const current = entities.get(request.input.entityId);
        return current && visible(current) ? withRevision(current) : null;
      }
      case 'entity.action_evidence':
        return entities.getOwnerActionEvidence(request.input.entityId, ownerUserId, request.input.requestId);
      case 'entity.owner_action': {
        if (!browserConfirmed || !privateOwnerAccess || owner?.userId !== ownerUserId)
          return { error: 'not_available' as const };
        const { messaging, legacyActionExportRoot } = owner;
        if (legacyActionExportRoot && !importedLegacyReceipts) {
          await importLegacyEntityOwnerReceipts(storage, legacyActionExportRoot, ownerUserId, () => source.assertCurrent());
          importedLegacyReceipts = true;
        }
        const { entityId, command } = request.input;
        const { requestId, expectedRevision } = command;
        // The parsed command has stable schema field order, independently of the request JSON.
        const digest = createHash('sha256').update(JSON.stringify(command)).digest('hex');
        return storage.runWrite(async () => {
          await source.assertCurrent();
          const receipts = (requests ??= openEntityOwnerRequests(db));
          const key: [string, string, string] = [ownerUserId, entityId, requestId];
          const prior = entities.getOwnerActionEvidence(entityId, ownerUserId, requestId);
          if (prior) {
            const saved = receipts.read(...key);
            if (prior.action !== command.action || !saved ||
              (saved !== digest && (!saved.startsWith('sha256:') || saved !== legacyEntityOwnerRequestDigest(key, command))))
              return { error: 'idempotency_conflict' as const };
            if (prior.action === 'hard_forget') return forgottenReceipt(entityId, 'replayed');
            return {
              outcome: 'replayed' as const, action: prior.action, memoryId: entityId,
              revision: prior.revision, status: prior.status,
            };
          }
          const current = entities.get(entityId);
          if (!current || !visible(current)) return { error: 'not_available' as const };
          if (entitySourceRevision(current) !== expectedRevision) return { error: 'stale_revision' as const };
          if (command.action !== 'hard_forget' && current.status !== 'active') return { error: 'not_available' as const };
          if (command.action === 'correct') {
            let available = false;
            for (const { threadId, messageId } of current.provenance) {
              if (!threadId || !messageId) {
                available = true;
                break;
              }
              if (!messaging || !(await source.canReadThread(threadId))) continue;
              const message = await messaging.get(messageId);
              if (message?.threadId !== threadId) continue;
              available = true;
              break;
            }
            if (!available) return { error: 'source_unavailable' as const };
            await source.assertCurrent();
          }
          try {
            return db.transaction(() => {
              const result = mutate(ownerUserId, entityId, command, Date.now());
              if (result.outcome === 'not_available' || result.outcome === 'stale_revision')
                return { error: result.outcome };
              receipts.insert(...key, digest);
              if (result.outcome === 'forgotten') return forgottenReceipt(entityId, 'applied');
              if (result.outcome !== 'applied' || command.action === 'hard_forget')
                throw new Error('Invalid entity lifecycle outcome');
              return {
                outcome: 'applied' as const, action: command.action, memoryId: entityId,
                revision: entitySourceRevision(result.entity), status: result.entity.status,
              };
            }).immediate();
          } catch (error) {
            if (error instanceof EntitySurfaceConflictError) return { error: 'conflict' as const };
            throw error;
          }
        });
      }
      case 'entity.mutate':
        return storage.runWrite(async () => {
          const { entityId, command, updatedAt } = request.input;
          await source.assertCurrent();
          const current = entities.get(entityId);
          if (!current || !visible(current)) return { outcome: 'not_available' as const };
          try {
            const result = mutate(ownerUserId, entityId, command, updatedAt);
            return result.outcome === 'applied' ? { ...result, entity: withRevision(result.entity) } : result;
          } catch (error) {
            if (error instanceof EntitySurfaceConflictError) return { outcome: 'conflict' as const };
            throw error;
          }
        });
    }
  };
}

function forgottenReceipt(memoryId: string, outcome: 'applied' | 'replayed') {
  return {
    action: 'hard_forget' as const,
    memoryId,
    outcome,
    forgetScope: {
      canonicalMemory: 'deleted' as const,
      derivedProjections: 'invalidated' as const,
      originalSource: 'preserved' as const,
      immutableAudit: 'retained' as const,
    },
  };
}
