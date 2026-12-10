import { randomUUID } from 'node:crypto';
import {
  type MemoryEvidenceRebuildJob,
  memoryEvidenceRebuildRequest,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import type { ModulePluginHostShape, PluginActionContext } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';

export const evidenceRebuildSchedule = 'evidence-rebuild';

export function createEvidenceRebuild(
  storage: { db: Database.Database; runWrite<T>(work: () => T | Promise<T>): Promise<T> },
  ownerUserId: string,
  schedules: NonNullable<ModulePluginHostShape['schedules']>,
  rebuild: (
    current: () => Promise<void>,
    report: (phase: string, percent: number) => Promise<void>,
    signal: AbortSignal,
  ) => Promise<{ docsIndexed: number; docsSkipped: number }>,
) {
  const { db } = storage;
  db.exec(`CREATE TABLE IF NOT EXISTS evidence_rebuild_jobs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL
  )`);
  const active = db.prepare<[], string>(`
    SELECT payload FROM evidence_rebuild_jobs WHERE status IN ('pending','running') ORDER BY rowid LIMIT 1
  `).pluck();
  const read = db.prepare<[string], string>('SELECT payload FROM evidence_rebuild_jobs WHERE id=?').pluck();
  const write = db.prepare<[string, string, string]>(`
    INSERT INTO evidence_rebuild_jobs(id,status,payload) VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload
  `);
  const save = (job: MemoryEvidenceRebuildJob) => write.run(job.id, job.status, JSON.stringify(job));

  return {
    async dispatch(value: unknown, caller?: PluginActionContext) {
      const request = memoryEvidenceRebuildRequest.parse(value);
      if (caller?.catId !== 'user' || caller.userId !== ownerUserId || caller.ownerAuthProvenance !== 'strict')
        throw new Error('evidence_rebuild_owner_required');
      await caller.assertCurrent();
      if (request.operation === 'index.rebuild.read') {
        const result = read.get(request.input.taskId);
        return result ? JSON.parse(result) as MemoryEvidenceRebuildJob : null;
      }
      const queued = await storage.runWrite(async () => {
        await caller.assertCurrent();
        if (active.get()) return { status: 409 as const, error: 'Rebuild already running' };
        const taskId = randomUUID();
        save({ id: taskId, status: 'pending', phase: '', percent: 0, startedAt: Date.now() });
        return { taskId };
      });
      if ('taskId' in queued) await schedules.triggerOwn({ contributionId: evidenceRebuildSchedule })
        .catch(() => caller.assertCurrent());
      return queued;
    },
    async run(signal: AbortSignal, assertCurrent: () => Promise<void>) {
      const current = async () => {
        signal.throwIfAborted();
        await assertCurrent();
        signal.throwIfAborted();
      };
      const activeJob = active.get();
      if (!activeJob) return;
      let job = JSON.parse(activeJob) as MemoryEvidenceRebuildJob;
      const publish = (changed: Partial<MemoryEvidenceRebuildJob>) =>
        storage.runWrite(async () => {
          await current();
          job = { ...job, ...changed };
          save(job);
        });
      const report = (phase: string, percent: number) => publish({ status: 'running', phase, percent });
      await report('scanning', 0);
      try {
        const result = await rebuild(current, report, signal);
        const completedAt = Date.now();
        await publish({
          status: 'done', phase: 'done', percent: 100, completedAt,
          result: { ...result, durationMs: completedAt - job.startedAt },
        });
      } catch (error) {
        await publish({
          status: 'error', error: error instanceof Error ? error.message : String(error), completedAt: Date.now(),
        });
      }
    },
  };
}
