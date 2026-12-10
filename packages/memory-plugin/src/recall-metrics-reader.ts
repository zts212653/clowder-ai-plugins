import {
  memoryRecallCrossCatMetricsResult,
  memoryRecallMetricsRequest,
  memoryRecallMetricsResult,
  type MemoryRecallMetricsResult,
} from '@clowder-ai/plugin-memory-contract/recall';
import { type ChildProcess, fork } from 'node:child_process';
import { resolve } from 'node:path';
import type {
  RecallMetricsJob,
  RecallMetricsProcessReply,
  RecallMetricsProcessResult,
} from './recall-metrics-process.js';

const CACHE_TTL_MS = 60_000;
const MAX_CACHE = 20;
const MAX_ACTIVE = 2;
const MAX_QUEUED = 64;
const PROCESS_ENTRY = new URL('./recall-metrics-process.js', import.meta.url);
export const RECALL_METRICS_TIMEOUT_MS = 8_000;

type RecallMetricsQuery = { days: number; catId?: string; toolName?: string };

/** Active requests own their jobs. A private process keeps synchronous SQLite work interruptible. */
export class RecallMetricsReader {
  private readonly databasePath: string;
  private readonly closed = new AbortController();
  private readonly running = new Set<Promise<void>>();
  private readonly queued: Array<() => void> = [];
  private readonly cache = new Map<string, { report: MemoryRecallMetricsResult; expiresAt: number }>();
  private readonly pending = new Map<string, { count: number; committedSequence: number }>();
  private requestSequence = 0;

  constructor(
    databasePath: string,
    private readonly timeoutMs = RECALL_METRICS_TIMEOUT_MS,
  ) {
    this.databasePath = databasePath && databasePath !== ':memory:' ? resolve(databasePath) : '';
  }

  async dispatch(input: unknown, assertCurrent: () => Promise<void>, signal?: AbortSignal) {
    const request = memoryRecallMetricsRequest.parse(input);
    const live = signal ? AbortSignal.any([signal, this.closed.signal]) : this.closed.signal;
    live.throwIfAborted();
    await assertCurrent();
    const result =
      request.operation === 'recall.metrics'
        ? await this.read(request.input, live, request.input.refresh)
        : memoryRecallCrossCatMetricsResult.parse(
            await this.execute(
              { databasePath: this.databasePath, kind: 'cross-cat', days: request.input.days, toMs: Date.now() },
              live,
            ),
          );
    live.throwIfAborted();
    await assertCurrent();
    return result;
  }

  async close(): Promise<void> {
    this.closed.abort(new Error('Recall metrics activation stopped'));
    await Promise.all(this.running);
  }

  private async read(query: RecallMetricsQuery, signal: AbortSignal, refresh = false) {
    const key = JSON.stringify([query.days, query.catId ?? null, query.toolName ?? null]);
    const cached = this.cache.get(key);
    if (!refresh && cached && cached.expiresAt > Date.now()) return cached.report;

    const sequence = ++this.requestSequence;
    const ordering = this.pending.get(key) ?? { count: 0, committedSequence: 0 };
    this.pending.set(key, ordering);
    ordering.count++;
    try {
      const report = memoryRecallMetricsResult.parse(
        await this.execute({ databasePath: this.databasePath, kind: 'recall', query, toMs: Date.now() }, signal),
      );
      signal.throwIfAborted();
      if (sequence > ordering.committedSequence) {
        // Keep this watermark while an older query is pending, including after eviction.
        ordering.committedSequence = sequence;
        if (!this.cache.has(key) && this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { report, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      return report;
    } finally {
      if (--ordering.count === 0) this.pending.delete(key);
    }
  }

  private execute(job: RecallMetricsJob, signal: AbortSignal): Promise<RecallMetricsProcessResult> {
    if (!this.databasePath) return Promise.reject(new Error('Recall metrics require a file-backed evidence database'));
    if (this.running.size >= MAX_ACTIVE && this.queued.length >= MAX_QUEUED)
      return Promise.reject(new Error('Recall metrics process queue is full'));
    signal.throwIfAborted();

    return new Promise((resolveResult, rejectResult) => {
      let child: ChildProcess | undefined;
      let settled = false;
      const finish = (error?: unknown, value?: RecallMetricsProcessResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error !== undefined) rejectResult(error);
        else resolveResult(value!);
      };
      const cancel = (error: unknown) => {
        const position = this.queued.indexOf(start);
        if (position !== -1) this.queued.splice(position, 1);
        finish(error);
        child?.kill('SIGKILL');
      };
      const abort = () => cancel(signal.reason);
      const timer = setTimeout(() => cancel(new Error('Recall metrics process timed out')), this.timeoutMs);
      const start = () => {
        let release!: () => void;
        const released = new Promise<void>((resolveExit) => {
          release = resolveExit;
        });
        this.running.add(released);
        const exited = () => {
          if (!this.running.delete(released)) return;
          finish(new Error('Recall metrics process exited without a result'));
          release();
          this.queued.shift()?.();
        };
        try {
          child = fork(PROCESS_ENTRY, [], {
            execArgv: ['--max-old-space-size=256'],
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          });
        } catch (error) {
          finish(error);
          exited();
          return;
        }
        child.once('message', (reply: RecallMetricsProcessReply) => {
          if (reply.ok) finish(undefined, reply.value);
          else finish(Object.assign(new Error(reply.error.message), { name: reply.error.name }));
          child?.kill('SIGKILL');
        });
        child.once('error', cancel);
        // Spawn errors can close without exit. Neither failure nor a kill request frees the slot.
        child.once('exit', exited);
        child.once('close', exited);
        child.send(job, (error) => {
          if (error) cancel(error);
        });
      };
      signal.addEventListener('abort', abort, { once: true });
      if (this.running.size < MAX_ACTIVE) start();
      else this.queued.push(start);
    });
  }
}
