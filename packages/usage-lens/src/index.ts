import { join } from 'node:path';
import {
  definePlugin,
  definePluginModule,
  type FeatureContext,
  type PluginHostActionContext,
} from '@clowder-ai/plugin-sdk';
import { handleApi, type ApiDeps } from './api.js';
import type { SyncResult } from './sync.js';
import { openUsageIndex, type UsageIndex } from './store.js';
import { readCheckpoint, syncUsage } from './sync.js';

export const PLUGIN_ID = 'official.usage-lens';
export const PLUGIN_CONTRACT_VERSION = '0.4.0-candidate.0';
const INDEX_FILE = 'usage-index.sqlite';

export default definePluginModule((manifest) =>
  definePlugin({
    manifest,
    activate: { 'usage-lens': (context: FeatureContext) => activate(context) },
  }));

function activate(context: FeatureContext) {
  const controller = new AbortController();
  let index: UsageIndex | undefined;
  let storeError: string | undefined;
  try {
    index = openUsageIndex(join(context.dataPath, INDEX_FILE));
    context.log('info', 'usage-lens.index.opened', { file: index.file });
  } catch (error) {
    storeError = 'index-unavailable';
    context.log('error', 'usage-lens.index.open-failed', {
      message: error instanceof Error ? error.message : 'unknown',
    });
  }

  let disposed = false;
  let running: Promise<SyncResult> | null = null;
  let lastSync: (SyncResult & { readonly at: number }) | null = null;

  const stoppedResult = (): SyncResult => ({
    state: disposed ? 'stopped' : 'unavailable',
    pages: 0,
    rowsSeen: 0,
    rowsWritten: 0,
    hasMore: true,
    rows: 0,
  });

  const sync = (options: { maxPages?: number; reset?: boolean; signal?: AbortSignal }): Promise<SyncResult> => {
    if (disposed) return Promise.resolve(stoppedResult());
    if (index === undefined) return Promise.resolve(stoppedResult());
    // One owner request at a time; a second panel read joins the running pass.
    if (running) return running;
    running = syncUsage(
      { usage: context.usage, storage: context.storage, index },
      { ...options, signal: controller.signal },
    )
      .then((result) => {
        lastSync = { ...result, at: Date.now() };
        if (result.state === 'error') {
          context.log('warn', 'usage-lens.sync.failed', { error: result.error ?? 'unknown' });
        }
        return result;
      })
      .catch((error: unknown) => {
        const result: SyncResult = {
          state: 'error',
          pages: 0,
          rowsSeen: 0,
          rowsWritten: 0,
          hasMore: true,
          rows: 0,
          error: error instanceof Error ? error.name : 'sync-failed',
        };
        lastSync = { ...result, at: Date.now() };
        context.log('warn', 'usage-lens.sync.failed', {
          message: error instanceof Error ? error.message : 'unknown',
        });
        return result;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  const deps: ApiDeps = {
    pluginInstanceId: context.pluginInstanceId,
    pluginId: PLUGIN_ID,
    contractVersion: PLUGIN_CONTRACT_VERSION,
    usage: context.usage,
    storage: context.storage,
    index,
    storeError,
    sync,
    checkpoint: () => readCheckpoint(context.storage),
    lastSync: () => lastSync,
    threadLabels: async (threadIds) => {
      if (threadIds.length === 0) return {};
      try {
        // One exact owner-visible candidate set; titles are Host-authored.
        const summaries = await context.threads.list({ threadIds: threadIds.slice(0, 100) });
        return Object.fromEntries(summaries.map((summary) => [summary.id, summary.title]));
      } catch (error) {
        context.log('warn', 'usage-lens.thread-labels.failed', {
          message: error instanceof Error ? error.message : 'unknown',
        });
        return {};
      }
    },
    log: (level, message, fields) => context.log(level, message, fields),
  };

  return {
    actions: {
      'usage-lens.api': (input: unknown, _native?: unknown, hostContext?: PluginHostActionContext) =>
        handleApi(input, hostContext, deps),
    },
    dispose() {
      disposed = true;
      controller.abort();
      try {
        index?.close();
      } catch (error) {
        context.log('warn', 'usage-lens.index.close-failed', {
          message: error instanceof Error ? error.message : 'unknown',
        });
      }
    },
  };
}
