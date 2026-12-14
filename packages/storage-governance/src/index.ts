import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { activityLabel, languageOf, pageIn, type Language } from './language.js';
import { localIndex } from './local-index.js';
import { indexStorage, overviewOf, pageStorage } from './pages.js';
import { scanStorage, type Sources, type StorageProgress } from './scan.js';

interface OwnerContext {
  kind: 'owner-http-request';
  userId: string;
  pluginInstanceId: string;
  operation: 'read' | 'write';
  assertCurrent(): Promise<void>;
}

type ReadState =
  | { state: 'running' }
  | { state: 'idle' }
  | { state: 'error' }
  | { state: 'ready'; sources: Sources };

interface Host {
  pluginInstanceId: string;
  dataPath?: string;
  storage?: {
    get(key: string): Promise<{ revision: number; value: unknown } | undefined>;
    compareAndSet(key: string, expected: number | null, value: unknown): Promise<{ applied: boolean }>;
  };
  worktreeRetention?: { request(rawBody?: string): Promise<object> };
  conversationStorage?: {
    startRead(): Promise<Sources>;
    beginRead?(): Promise<void>;
    getRead?(): Promise<ReadState>;
    cancelRead?(): Promise<void>;
    beginJob?(): Promise<string>;
    getJob?(id: string): Promise<ReadState>;
    registration?(): Promise<Sources['roots']>;
    lifecycle?(raw: string): Promise<object>;
  };
}

type RunningScan = {
  state: 'running';
  startedAt: number;
  previousDurationMs?: number;
  progress: Omit<StorageProgress, 'phase'> & { phase: StorageProgress['phase'] | 'preparing' | 'publishing' | 'cancelling' };
};
type FailedScan = { state: 'error'; error: string };
type State = RunningScan | { state: 'ready'; confirmed?: true } | FailedScan;
type Snapshot = Record<string, unknown> & { scannedAt: string };
type Index = ReturnType<typeof indexStorage>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function snapshotSummary(value: unknown) {
  if (!isRecord(value)) return;
  const generation = value.scannedAt;
  if (typeof generation === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(generation)
    && Number.isFinite(Date.parse(generation))) return { ...value, scannedAt: generation };
}

function json(status: number, payload: object) {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: JSON.stringify(payload) };
}

function pageOf(index: Index, raw: Record<string, unknown>, language: Language) {
  const page = pageStorage(index, raw, language);
  return page ? json(200, page) : json(400, { error: 'invalid-page' });
}

export default {
  create() {
    return {
      start(host: Host) {
        const scans = new Map<string, State>();
        const scanSignals = new Map<string, AbortController>();
        const published = new Map<string, { summary: Snapshot; index?: Index }>();
        const awaiting = new Map<string, { generation: string; failure: FailedScan; index?: Index }>();
        const previousDurations = new Map<string, number>();
        const snapshotKey = (userId: string) =>
          'snapshot:v1:' + createHash('sha256').update(JSON.stringify([host.pluginInstanceId, userId])).digest('hex');
        const durationKey = (userId: string) => 'last-scan-duration:' + snapshotKey(userId);
        const diskIndex = (key: string) => localIndex(host.dataPath, key.slice('snapshot:v1:'.length));
        // undefined is a confirmed missing snapshot. null means its state could not be read.
        const readSnapshot = (key: string) => Promise.resolve().then(() => host.storage?.get(key)).catch(() => null);
        function acceptSnapshot(userId: string, key: string, summary: Snapshot) {
          const previous = published.get(userId);
          const pending = awaiting.get(userId);
          const matching = pending?.generation === summary.scannedAt ? pending : undefined;
          const same = previous?.summary.scannedAt === summary.scannedAt;
          if (!same && !matching?.index && !diskIndex(key)?.has(summary.scannedAt)) {
            if (pending && !matching) awaiting.delete(userId);
            return previous;
          }
          const current = same ? previous : { summary, index: matching?.index };
          published.set(userId, current);
          awaiting.delete(userId);
          // Only the failure for this publication can become a successful scan.
          if (matching && scans.get(userId) === matching.failure) scans.set(userId, { state: 'ready', confirmed: true });
          return current;
        }
        async function readPublished(userId: string, key: string) {
          const previous = published.get(userId);
          const pending = awaiting.get(userId);
          if (previous && !pending) return previous.summary;
          const saved = await readSnapshot(key);
          if (published.get(userId) !== previous || awaiting.get(userId) !== pending) {
            return published.get(userId)?.summary;
          }
          const summary = snapshotSummary(saved?.value);
          if (saved === undefined) awaiting.delete(userId);
          return (summary ? acceptSnapshot(userId, key, summary) : previous)?.summary ?? summary;
        }
        // Coalesce cold overview and detail requests for the same authoritative generation.
        const retained = new Map<string, { generation: string; task: Promise<void> }>();
        function retain(key: string, disk: NonNullable<ReturnType<typeof localIndex>>, generation: string) {
          const previous = retained.get(key);
          if (previous?.generation === generation) return previous.task;
          const task = disk.retain(generation).catch(() => {
            if (retained.get(key)?.task === task) retained.delete(key);
          });
          retained.set(key, { generation, task });
          return task;
        }
        async function saveDuration(userId: string, duration: number) {
          previousDurations.set(userId, duration);
          const stored = await host.storage?.get(durationKey(userId));
          await host.storage?.compareAndSet(durationKey(userId), stored?.revision ?? null, duration);
        }
        const readStages = new Map<string, 'sources' | 'background' | 'scan'>();
        const polling = new Set<string>();
        const sources = host.conversationStorage;
        const finishScan = (userId: string, input: Sources) => {
          const running = scans.get(userId);
          const signal = scanSignals.get(userId)?.signal;
          if (running?.state !== 'running' || !signal || signal.aborted) return;
          const fail = (error: string) => {
            if (signal.aborted) return;
            readStages.delete(userId);
            scanSignals.delete(userId);
            const failure = { state: 'error' as const, error };
            scans.set(userId, failure);
            return failure;
          };
          const key = snapshotKey(userId);
          const storage = host.storage;
          void scanStorage(input, signal, (progress) => {
            running.progress = progress;
          }).then(indexStorage).then(async (index) => {
            if (signal.aborted) return;
            const saved = await readSnapshot(key);
            if (signal.aborted) return;
            const previous = published.has(userId) || isRecord(saved?.value);
            if (previous && index.summary.coverageFailures > 0) return fail('scan-incomplete');
            if (saved === null) return fail('snapshot-commit-failed');

            const disk = diskIndex(key);
            running.progress.phase = 'publishing';
            const prior = snapshotSummary(saved?.value);
            if (prior) acceptSnapshot(userId, key, prior);
            const priorGeneration = saved === undefined ? null : prior?.scannedAt;
            if (disk && storage) {
              if (priorGeneration === undefined) return fail('snapshot-commit-failed');
              const reconciled = await disk.settle(priorGeneration).then(() => true, () => false);
              if (!reconciled) return fail('detail-index-unavailable');
              if (priorGeneration && disk.has(priorGeneration)) await retain(key, disk, priorGeneration);
            }
            if (signal.aborted) return;
            // Even a same-millisecond scan must have a distinct authoritative identity.
            if (priorGeneration && index.summary.scannedAt <= priorGeneration) {
              index.summary.scannedAt = new Date(Date.parse(priorGeneration) + 1).toISOString();
            }
            const indexed = disk ? await (storage ? disk.stage(index, signal) : disk.save(index, signal))
              .then(() => true, () => false) : false;
            if (signal.aborted) return;
            if (disk && !indexed && previous) return fail('detail-index-unavailable');
            const summary = overviewOf(index);
            const generation = summary.scannedAt;
            if (storage) {
              const committed = await Promise.resolve()
                .then(() => storage.compareAndSet(key, saved?.revision ?? null, summary))
                .catch(() => undefined);
              const savedAfterWrite = committed?.applied ? undefined : await readSnapshot(key);
              const readback = snapshotSummary(savedAfterWrite?.value);
              const actual = committed?.applied ? generation
                : savedAfterWrite === undefined ? null : readback?.scannedAt;
              if (disk && indexed && actual !== undefined) {
                await disk.settle(actual).catch(() => undefined);
                if (actual && (actual === generation || disk.has(actual))) await retain(key, disk, actual);
              }
              if (actual !== generation || committed?.applied === false) {
                if (readback) acceptSnapshot(userId, key, readback);
                const failure = fail('snapshot-commit-failed');
                if (failure && committed === undefined && actual === undefined) {
                  awaiting.set(userId, { generation, failure, index: indexed ? undefined : index });
                }
                return;
              }
            }
            await saveDuration(userId, Math.max(1, Date.now() - running.startedAt)).catch(() => undefined);
            if (signal.aborted) return;
            readStages.delete(userId);
            scanSignals.delete(userId);
            awaiting.delete(userId);
            published.set(userId, { index, summary });
            scans.set(userId, { state: 'ready' });
          }).catch(() => fail('scan-failed'));
        };
        async function finishBackgroundRead(userId: string, getRead: () => Promise<ReadState>, signal: AbortSignal) {
          try {
            while (!signal.aborted) {
              const next = await getRead();
              if (signal.aborted) return;
              if (next.state === 'ready') {
                readStages.set(userId, 'scan');
                finishScan(userId, next.sources);
                return;
              }
              if (next.state !== 'running') break;
              await wait(300, undefined, { signal, ref: false });
            }
          } catch {
            if (signal.aborted) return;
          }
          if (signal.aborted) return;
          scanSignals.delete(userId);
          readStages.delete(userId);
          scans.set(userId, { state: 'error', error: 'sources-unavailable' });
        }
        async function action(input: unknown, _native?: unknown, owner?: OwnerContext) {
          if (owner?.kind !== 'owner-http-request' || owner.pluginInstanceId !== host.pluginInstanceId)
            return json(403, { error: 'owner-required' });
          if (!isRecord(input) || !isRecord(input.request)) return json(400, { error: 'invalid-request' });
          const { method, query, path } = input.request;
          const language = languageOf(input.request.headers);
          if (method !== 'GET' && method !== 'POST') return json(405, { error: 'invalid-method' });
          if (owner.operation !== (method === 'GET' ? 'read' : 'write')) return json(403, { error: 'owner-required' });
          await owner.assertCurrent();
          let state = scans.get(owner.userId);
          const statusOnly = method === 'GET' && isRecord(query) && query.view === 'status';
          const overviewOnly = method === 'GET' && (path === 'overview' || (isRecord(query) && query.view === 'overview'));
          if (!sources && !overviewOnly)
            return json(200, statusOnly ? { activity: null } : { state: 'error', error: 'host-capability-unavailable' });
          const body = isRecord(input.request.body) ? input.request.body : {};
          const postQuery = isRecord(body.query) ? body.query : undefined;
          if (method === 'POST' && postQuery) {
            const key = snapshotKey(owner.userId);
            await readPublished(owner.userId, key);
            await owner.assertCurrent();
            // Another request may have confirmed and retired the previous generation while we waited.
            const current = published.get(owner.userId);
            if (current?.index) return pageOf(current.index, postQuery, language);
            const generation = current?.summary.scannedAt;
            const disk = diskIndex(key);
            if (disk && generation) {
              if (disk.has(generation)) {
                const page = disk.page(generation, postQuery, language);
                await retain(key, disk, generation);
                return page ? json(200, page) : json(400, { error: 'invalid-page' });
              }
            }
            return json(200, scans.get(owner.userId) ?? { state: 'idle' });
          }

          if (method === 'POST' && sources) {
            if (body.action === 'cancel') {
              if (state?.state !== 'running') return json(200, { state: 'idle' });
              if (state.progress.phase === 'publishing' || state.progress.phase === 'cancelling') return json(200, state);
              const preparing = readStages.get(owner.userId) !== 'scan';
              state.progress.phase = 'cancelling';
              scanSignals.get(owner.userId)?.abort();
              if (preparing) await sources.cancelRead?.().catch(() => undefined);
              scanSignals.delete(owner.userId);
              scans.delete(owner.userId);
              readStages.delete(owner.userId);
              return json(200, { state: 'idle' });
            }
            if (state?.state === 'running') return json(200, state);
            const running: RunningScan = {
              state: 'running', startedAt: Date.now(), previousDurationMs: previousDurations.get(owner.userId),
              progress: { phase: 'preparing', rootsDone: 0, rootsTotal: 0, filesSeen: 0 },
            };
            scans.set(owner.userId, running);
            const jobController = new AbortController();
            scanSignals.set(owner.userId, jobController);
            if (running.previousDurationMs === undefined && host.storage) {
              const stored = await host.storage.get(durationKey(owner.userId)).catch(() => undefined);
              const value = stored?.value;
              if (typeof value === 'number' && Number.isFinite(value) && value > 0)
                running.previousDurationMs = value;
              if (jobController.signal.aborted) return json(200, { state: 'idle' });
            }
            const background = sources.beginJob && sources.getJob ? sources.getJob : undefined;
            if (background || (sources.beginRead && sources.getRead)) {
              readStages.set(owner.userId, background ? 'background' : 'sources');
              try {
                if (background && sources.beginJob) {
                  const id = await sources.beginJob();
                  void finishBackgroundRead(owner.userId, () => background(id), jobController.signal);
                } else {
                  await sources.beginRead?.();
                }
              } catch {
                if (!jobController.signal.aborted) {
                  readStages.delete(owner.userId);
                  scanSignals.delete(owner.userId);
                  scans.set(owner.userId, { state: 'error', error: 'sources-unavailable' });
                }
              }
              if (jobController.signal.aborted) return json(200, { state: 'idle' });
              const failed = scans.get(owner.userId);
              return json(200, failed?.state === 'error' ? failed : running);
            }
            try {
              const input = await sources.startRead();
              if (!jobController.signal.aborted) finishScan(owner.userId, input);
            } catch {
              if (!jobController.signal.aborted) {
                scanSignals.delete(owner.userId);
                scans.set(owner.userId, { state: 'error', error: 'sources-unavailable' });
              }
            }
            return json(200, scans.get(owner.userId) ?? { state: 'idle' });
          }

          if (sources && !overviewOnly && state?.state === 'running' && readStages.get(owner.userId) === 'sources' && !polling.has(owner.userId)) {
            polling.add(owner.userId);
            const next = await Promise.resolve()
              .then(() => sources.getRead!())
              .catch(() => ({ state: 'error' as const }));
            polling.delete(owner.userId);
            if (scans.get(owner.userId) !== state) {
              state = scans.get(owner.userId);
            } else if (next.state === 'ready') {
              readStages.set(owner.userId, 'scan');
              finishScan(owner.userId, next.sources);
            } else if (next.state === 'idle') {
              readStages.delete(owner.userId);
              scanSignals.delete(owner.userId);
              scans.delete(owner.userId);
              state = undefined;
            } else if (next.state === 'error') {
              readStages.delete(owner.userId);
              scanSignals.delete(owner.userId);
              state = { state: 'error', error: 'sources-unavailable' };
              scans.set(owner.userId, state);
            }
          }

          if (overviewOnly) {
            const key = snapshotKey(owner.userId);
            const observed = await readPublished(owner.userId, key);
            const registration = observed ? undefined : await sources?.registration?.().catch(() => undefined);
            await owner.assertCurrent();
            const current = published.get(owner.userId);
            const summary = current?.summary ?? observed;
            const currentJob = scans.get(owner.userId);
            const pending = awaiting.get(owner.userId);
            const job = !sources ? { state: 'error', error: 'host-capability-unavailable' }
              : pending && pending.failure === currentJob ? { ...currentJob, confirming: true }
                : currentJob ?? { state: 'idle' };
            const needsLegacyPoll = readStages.get(owner.userId) === 'sources';
            if (summary) {
              const disk = current && !current.index && sources ? diskIndex(key) : undefined;
              const generation = summary.scannedAt;
              const onDisk = Boolean(disk?.has(generation));
              if (disk && onDisk) await retain(key, disk, generation);
              const detailsAvailable = Boolean(sources && (current?.index || onDisk));
              return json(200, { ...summary, state: 'ready', detailsAvailable, job, needsLegacyPoll });
            }
            return json(200, { state: job.state, job, needsLegacyPoll, registration });
          }

          if (statusOnly) {
            const activity =
              state?.state === 'running' ? { kind: 'busy', label: activityLabel(language, 'busy') }
                : state?.state === 'ready' ? { kind: 'unread', label: activityLabel(language, 'unread') }
                  : null;
            return json(200, { activity });
          }

          const current = published.get(owner.userId)?.index;
          return current ? pageOf(current, isRecord(query) ? query : {}, language) : json(200, state ?? { state: 'idle' });
        }
        async function panel(input: unknown, _native?: unknown, owner?: OwnerContext) {
          if (owner?.kind !== 'owner-http-request' || owner.pluginInstanceId !== host.pluginInstanceId)
            return json(403, { error: 'owner-required' });
          await owner.assertCurrent();
          const language = languageOf(isRecord(input) && isRecord(input.request) ? input.request.headers : undefined);
          const body = pageIn(language, await readFile(new URL('./page.html', import.meta.url), 'utf8'));
          // The body depends on Accept-Language. The Host refuses a `Vary` response header, so never cache it.
          return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, body };
        }
        return {
          actions: {
            async 'storage-governance.conversation-lifecycle'(input: unknown, _native?: unknown, owner?: OwnerContext) {
              if (owner?.kind !== 'owner-http-request' || owner.pluginInstanceId !== host.pluginInstanceId || owner.operation !== 'write')
                return json(403, { error: 'owner-required' });
              if (!isRecord(input) || !isRecord(input.request) || input.request.method !== 'POST')
                return json(400, { error: 'invalid-request' });
              await owner.assertCurrent();
              if (!sources?.lifecycle) return json(200, { state: 'unavailable' });
              if (!(input.request.rawBody instanceof Uint8Array)) return json(400, { error: 'original-request-required' });
              return json(200, await sources.lifecycle(Buffer.from(input.request.rawBody).toString('utf8')));
            },
            async 'storage-governance.retention'(input: unknown, _native?: unknown, owner?: OwnerContext) {
              if (owner?.kind !== 'owner-http-request' || owner.pluginInstanceId !== host.pluginInstanceId)
                return json(403, { error: 'owner-required' });
              if (!isRecord(input) || !isRecord(input.request)) return json(400, { error: 'invalid-request' });
              const { method, rawBody } = input.request;
              if (method !== 'GET' && method !== 'POST') return json(405, { error: 'invalid-method' });
              if (owner.operation !== (method === 'GET' ? 'read' : 'write')) return json(403, { error: 'owner-required' });
              await owner.assertCurrent();
              if (!host.worktreeRetention) return json(200, { state: 'unavailable' });
              if (method === 'GET') return json(200, await host.worktreeRetention.request());
              if (!(rawBody instanceof Uint8Array)) return json(400, { error: 'original-request-required' });
              return json(200, await host.worktreeRetention.request(Buffer.from(rawBody).toString('utf8')));
            },
            'storage-governance.scan': action,
            'storage-governance.panel': panel,
          },
          stop() {
            for (const job of scanSignals.values()) job.abort();
            scanSignals.clear();
            scans.clear();
            published.clear();
            awaiting.clear();
            readStages.clear();
            previousDurations.clear();
            polling.clear();
          },
        };
      },
    };
  },
};
