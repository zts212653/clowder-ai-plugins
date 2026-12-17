import { handlePlansApi } from './api.js';
import type {
  ActionCallerContext,
  HttpWebhookRequest,
  ModuleActivation,
  ModuleDefinition,
  ModuleEntrypoint,
  ModuleHost,
  OwnerHttpContext,
} from './host.js';
import {
  DEFAULT_OWNER_ID,
  PLUGIN_CONTRACT_VERSION,
  PLUGIN_ID,
  PlansError,
} from './model.js';
import { PLANS_ACTION_METHODS } from './plans-mcp-server.js';
import {
  PlansService,
  resolveOwnerId,
  type ListPlansFilter,
  type NotePlanInput,
  type ServiceActor,
  type SetPlanInput,
  type StartPlanInput,
} from './service.js';

export { PLUGIN_CONTRACT_VERSION, PLUGIN_ID, deriveHandler } from './model.js';
export { PlansService } from './service.js';
export { createPlansMcpServer, PLANS_ACTION_METHODS } from './plans-mcp-server.js';
export type { ModuleEntrypoint, ModuleHost, ModuleActivation } from './host.js';
export type {
  Plan,
  PlanState,
  AcceptanceItem,
  LegacyBacklogItem,
  PatrolEntry,
  EscalationLevel,
  WaitingState,
} from './model.js';

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function unwrapWebhookRequest(input: unknown): HttpWebhookRequest {
  const rec = asRecord(input);
  if (rec.request && typeof rec.request === 'object' && !Array.isArray(rec.request)) {
    return rec.request as HttpWebhookRequest;
  }
  return rec as HttpWebhookRequest;
}

function resolveActionActor(native: unknown, hostContext: unknown): ServiceActor {
  const ctx = {
    ...asRecord(native),
    ...asRecord(hostContext),
  } as ActionCallerContext;
  const ownerId = resolveOwnerId(ctx.ownerUserId ?? ctx.userId ?? ctx.ownerId ?? DEFAULT_OWNER_ID);
  const memberActor = ctx.catId ?? ctx.memberId ?? ctx.actorId;
  const isOwner =
    ctx.isOwner === true ||
    ctx.kind === 'owner-http-request' ||
    (!memberActor || memberActor === ownerId);
  const sourceObj = asRecord(ctx.source);
  const sourceMessageId =
    (typeof ctx.originTriggerMessageId === 'string' && ctx.originTriggerMessageId.trim()) ||
    (typeof sourceObj.sourceMessageId === 'string' && sourceObj.sourceMessageId.trim()) ||
    (typeof ctx.messageId === 'string' && ctx.messageId.trim()) ||
    undefined;
  return {
    ownerId,
    actorId: memberActor ?? ownerId,
    isOwner,
    ...(typeof ctx.threadId === 'string' && ctx.threadId ? { threadId: ctx.threadId } : {}),
    ...(sourceMessageId ? { messageId: sourceMessageId } : {}),
  };
}

function formatActionError(error: unknown): { readonly status: number; readonly error: string } {
  if (error instanceof PlansError) {
    return { status: error.status, error: error.message };
  }
  return {
    status: 500,
    error: error instanceof Error ? error.message : 'Plans action failed',
  };
}

export function createPlansModule(options: { readonly now?: () => number } = {}): ModuleEntrypoint {
  return {
    create(_manifest: unknown): ModuleDefinition {
      return {
        async start(host: ModuleHost): Promise<ModuleActivation> {
          const service = new PlansService(host, options.now);
          let stopped = false;

          try {
            const migration = await service.migrateOnStart();
            if (migration.ownersMigrated > 0 || migration.plansMigrated > 0) {
              host.log('info', 'plans.v2_migrated', { ...migration });
            }
          } catch (error) {
            host.log('warn', 'plans.v2_migration_failed', {
              error: error instanceof Error ? error.message : 'unknown',
            });
          }

          const runWebhook = async (
            request: HttpWebhookRequest,
            context?: OwnerHttpContext,
          ) => handlePlansApi(service, host, request, context);

          const actions: ModuleActivation['actions'] = {
            'plans.api': async (input, _native, hostContext) =>
              runWebhook(unwrapWebhookRequest(input), hostContext as OwnerHttpContext | undefined),

            'plans.tick': async () => {
              if (stopped) return { skipped: true };
              return service.tick();
            },

            'plans.legacy-import.status': async (_input, native, hostContext) => {
              const actor = resolveActionActor(native, hostContext);
              const stats = await service.legacyImportStatus(actor.ownerId);
              return {
                status: 'ok',
                summary:
                  stats.importedCount === 0
                    ? '尚未导入旧版 Mission Hub / Backlog 条目。可在规划主看板点击「导入旧 Backlog」完成一次性迁入。'
                    : `已导入 ${stats.importedCount} 条旧 Backlog（含 ${stats.withLegacyProjectIdCount} 条历史 projectId 条目，当前未了结 ${stats.openImportedCount} 条）。`,
                ...stats,
              };
            },

            [PLANS_ACTION_METHODS.note]: async (input, native, hostContext) => {
              try {
                const actor = resolveActionActor(native, hostContext);
                const plan = await service.note(actor, asRecord(input) as unknown as NotePlanInput);
                return { ok: true, plan };
              } catch (error) {
                return formatActionError(error);
              }
            },

            [PLANS_ACTION_METHODS.list]: async (input, native, hostContext) => {
              try {
                const actor = resolveActionActor(native, hostContext);
                const plans = await service.list(
                  actor.ownerId,
                  asRecord(input) as unknown as ListPlansFilter,
                );
                return {
                  ok: true,
                  count: plans.length,
                  plans: plans.map((plan) => ({
                    ...plan,
                    ...(plan.state === 'doing' ? { handler: plan.waiting?.on ?? plan.assignee } : {}),
                  })),
                };
              } catch (error) {
                return formatActionError(error);
              }
            },

            [PLANS_ACTION_METHODS.set]: async (input, native, hostContext) => {
              try {
                const actor = resolveActionActor(native, hostContext);
                const plan = await service.set(actor, asRecord(input) as unknown as SetPlanInput);
                return { ok: true, plan };
              } catch (error) {
                return formatActionError(error);
              }
            },

            [PLANS_ACTION_METHODS.start]: async (input, native, hostContext) => {
              try {
                const actor = resolveActionActor(native, hostContext);
                const result = await service.start(
                  actor,
                  asRecord(input) as unknown as StartPlanInput,
                );
                return { ok: true, ...result };
              } catch (error) {
                return formatActionError(error);
              }
            },
          };

          host.log('info', 'plans.started', {
            pluginId: PLUGIN_ID,
            contractVersion: PLUGIN_CONTRACT_VERSION,
          });

          return {
            actions,
            stop() {
              stopped = true;
              host.log('info', 'plans.stopped', { pluginId: PLUGIN_ID });
            },
          };
        },
      };
    },
  };
}

const entrypoint: ModuleEntrypoint = createPlansModule();
export default entrypoint;
