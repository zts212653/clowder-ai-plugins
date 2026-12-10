import type {
  MemoryRecallCrossCatMetricsResult,
  MemoryRecallMetricsResult,
} from '@clowder-ai/plugin-memory-contract/recall';
import Database from 'better-sqlite3';
import { memorySqliteBinding } from './open-memory-storage.js';
import { CrossCatMetricsComputer } from './recall-cross-cat-metrics-compute.js';
import { RecallMetricsComputer } from './recall-metrics-compute.js';

export type RecallMetricsJob = { databasePath: string; toMs: number } & (
  | { kind: 'recall'; query: { days: number; catId?: string; toolName?: string } }
  | { kind: 'cross-cat'; days: number }
);
export type RecallMetricsProcessResult = MemoryRecallMetricsResult | MemoryRecallCrossCatMetricsResult;
export type RecallMetricsProcessReply =
  | { ok: true; value: RecallMetricsProcessResult }
  | { ok: false; error: { name: string; message: string } };

function compute(job: RecallMetricsJob): RecallMetricsProcessResult {
  const db = new Database(job.databasePath, {
    readonly: true,
    fileMustExist: true,
    nativeBinding: memorySqliteBinding(),
  });
  try {
    return job.kind === 'recall'
      ? new RecallMetricsComputer(db).computeMetrics({ ...job.query, toMs: job.toMs })
      : new CrossCatMetricsComputer(db).compute(job.days, job.toMs);
  } finally {
    db.close();
  }
}

// The activation starts this fixed bundled entry and supplies its own canonical database.
process.once('message', (job: RecallMetricsJob) => {
  let reply: RecallMetricsProcessReply;
  try {
    reply = { ok: true, value: compute(job) };
  } catch (error) {
    reply = {
      ok: false,
      error:
        error instanceof Error
          ? { name: error.name, message: error.message }
          : { name: 'Error', message: String(error) },
    };
  }
  process.send?.(reply, () => process.disconnect?.());
});
