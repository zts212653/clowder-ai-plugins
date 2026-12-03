import { join } from 'node:path';
import { handleApi, type ApiDeps } from './api.js';
import type { ModuleActivation, ModuleDefinition, ModuleEntrypoint, ModuleHost } from './host.js';
import { openUsageIndex, type UsageIndex } from './store.js';
import { readCheckpoint, syncUsage } from './sync.js';
import type { SyncResult } from './sync.js';

export const PLUGIN_ID = 'official.usage-lens';
export const PLUGIN_CONTRACT_VERSION = '0.4.0-candidate.0';
const INDEX_FILE = 'usage-index.sqlite';

const entrypoint: ModuleEntrypoint = {
  create(_manifest: unknown): ModuleDefinition {
    return {
      async start(host: ModuleHost): Promise<ModuleActivation> {
        const controller = new AbortController();
        let index: UsageIndex | undefined;
        let storeError: string | undefined;
        try {
          index = openUsageIndex(join(host.dataPath, INDEX_FILE));
          host.log('info', 'usage-lens.index.opened', { file: index.file, indexId: index.indexId });
        } catch (error) {
          storeError = 'index-unavailable';
          host.log('error', 'usage-lens.index.open-failed', {
            message: error instanceof Error ? error.message : 'unknown',
          });
        }

        let disposed = false;
        // One in-flight pass per owner; a second panel read joins the running pass.
        const running = new Map<string, Promise<SyncResult>>();
        const lastSync = new Map<string, SyncResult & { readonly at: number }>();

        const stoppedResult = (state: SyncResult['state']): SyncResult => ({
          state,
          pages: 0,
          rowsSeen: 0,
          rowsWritten: 0,
          hasMore: true,
          rows: 0,
        });

        const sync = (
          ownerId: string,
          options: { maxPages?: number; reset?: boolean; signal?: AbortSignal },
        ): Promise<SyncResult> => {
          if (disposed) return Promise.resolve(stoppedResult('stopped'));
          if (index === undefined) return Promise.resolve(stoppedResult('error'));
          const active = running.get(ownerId);
          if (active) return active;
          const pass = syncUsage(
            { ownerId, usage: host.usage, storage: host.storage, index },
            { ...options, signal: controller.signal },
          )
            .then((result) => {
              lastSync.set(ownerId, { ...result, at: Date.now() });
              if (result.state === 'error') {
                host.log('warn', 'usage-lens.sync.failed', { error: result.error ?? 'unknown' });
              }
              return result;
            })
            .catch((error: unknown) => {
              const result: SyncResult = {
                ...stoppedResult('error'),
                error: error instanceof Error ? error.name : 'sync-failed',
              };
              lastSync.set(ownerId, { ...result, at: Date.now() });
              host.log('warn', 'usage-lens.sync.failed', {
                message: error instanceof Error ? error.message : 'unknown',
              });
              return result;
            })
            .finally(() => {
              running.delete(ownerId);
            });
          running.set(ownerId, pass);
          return pass;
        };

        const deps: ApiDeps = {
          pluginInstanceId: host.pluginInstanceId,
          pluginId: PLUGIN_ID,
          contractVersion: PLUGIN_CONTRACT_VERSION,
          usage: host.usage,
          storage: host.storage,
          index,
          storeError,
          sync,
          checkpoint: (ownerId) => readCheckpoint(host.storage, ownerId),
          lastSync: (ownerId) => lastSync.get(ownerId) ?? null,
          listThreads: async (threadIds) => {
            // One exact owner-visible candidate set: the current visibility truth.
            const summaries = await host.threads.list({ threadIds: [...threadIds] });
            return summaries.map((summary) => ({ id: summary.id, title: summary.title }));
          },
          log: (level, message, fields) => host.log(level, message, fields),
        };

        return {
          actions: {
            'usage-lens.api': (input: unknown, _native?: unknown, hostContext?: unknown) =>
              handleApi(input, hostContext, deps),
          },
          stop() {
            disposed = true;
            controller.abort();
            running.clear();
            try {
              index?.close();
            } catch (error) {
              host.log('warn', 'usage-lens.index.close-failed', {
                message: error instanceof Error ? error.message : 'unknown',
              });
            }
          },
        };
      },
    };
  },
};

export default entrypoint;
