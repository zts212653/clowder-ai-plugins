import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { distillationDispatchSchema } from '@clowder-ai/plugin-memory-contract/governance';
import Database from 'better-sqlite3';

import { DeidentificationService, type DeidentifiedEvidence } from '../governance/deidentification-service.js';
import type { MemoryHostPorts } from '../host-port.js';
import { loadMemoryVectorExtension, memorySqliteBinding, type openMemoryStorage } from '../open-memory-storage.js';
import { atomicWriteUtf8 } from '../profile/atomic-profile-write.js';

const distillable = new Set(['lesson', 'decision']);

type CandidateRow = {
  id: string;
  anchor: string;
  status: 'pending' | 'approved' | 'rejected';
  evidence_json: string;
  nominated_at: string;
  reviewed_at: string | null;
};

interface EvidenceRow {
  anchor: string;
  kind: string;
  title: string;
  summary: string | null;
  keywords: string | null;
  generalizable: number | null;
}

export function createDistillation(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  paths: { dataDir: string; globalDbPath: string; ownerUserId: string },
) {
  const { db } = storage;
  let global: Database.Database | undefined;
  const openGlobalProjection = (): Database.Database =>
    (global ??= openKnowledgeProjection(paths.globalDbPath, [db.name]));
  const candidateTableExists = () => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'distillation_candidates'").get());
  return {
    openGlobalProjection,
    close() {
      global?.close();
    },
    async dispatch(value: unknown) {
      const request = distillationDispatchSchema.parse(value);
      const caller = await source.caller();
      if (caller.viewer.type !== 'user' || caller.userId !== paths.ownerUserId) {
        return { status: 403, error: 'The configured owner is required' };
      }
      if (request.operation === 'distillation.candidates') {
        await source.assertCurrent();
        if (!candidateTableExists()) return { candidates: [] };
        const rows = db.prepare<[], CandidateRow>(`
          SELECT id, anchor, status, evidence_json, nominated_at FROM distillation_candidates WHERE status = 'pending'
        `).all();
        return { candidates: rows.map((row) => ({
          id: row.id,
          anchor: row.anchor,
          status: row.status,
          sanitizedTitle: (JSON.parse(row.evidence_json) as DeidentifiedEvidence).sanitizedTitle,
          nominatedAt: row.nominated_at,
        })) };
      }
      return storage.runWrite(async () => {
        await source.assertCurrent();
        if (request.operation === 'distillation.review') {
          const { id, decision } = request.input;
          const row = candidateTableExists() && db.prepare<[string], CandidateRow>(`
            SELECT id, anchor, status, evidence_json, nominated_at, reviewed_at FROM distillation_candidates WHERE id = ?
          `).get(id);
          if (!row) return { status: 404, error: `Candidate "${id}" not found` };
          const reviewedAt = row.status === 'approved' && row.reviewed_at ? row.reviewed_at : new Date().toISOString();
          if (decision === 'reject') {
            db.prepare("UPDATE distillation_candidates SET status = 'rejected', reviewed_by = ?, reviewed_at = ? WHERE id = ?")
              .run(caller.userId, reviewedAt, id);
            return { ok: true, id, decision };
          }

          const evidence = JSON.parse(row.evidence_json) as DeidentifiedEvidence;
          const root = resolveDistilledTruthRoot(paths.dataDir);
          const target = join(root, `${id}.md`);
          const existing = lstatSync(target, { throwIfNoEntry: false });
          if (existing && !existing.isFile()) return { status: 503, error: 'Distilled truth source is unavailable' };
          const projection = openGlobalProjection();
          const content = formatDistilledTruth(row, evidence, caller.userId, reviewedAt);
          projection.transaction(() => {
            projection.prepare(`
              INSERT INTO evidence_docs(anchor, kind, status, title, summary, keywords, updated_at)
              VALUES (?, ?, 'active', ?, ?, ?, ?)
              ON CONFLICT (anchor) DO UPDATE SET
                kind = excluded.kind, status = excluded.status, title = excluded.title,
                summary = excluded.summary, keywords = excluded.keywords, updated_at = excluded.updated_at
            `).run(`distilled:${id}`, evidence.original.kind, evidence.sanitizedTitle, evidence.sanitizedSummary,
              JSON.stringify(evidence.sanitizedKeywords), reviewedAt);
            atomicWriteUtf8(target, content);
          })();
          db.prepare(`
            UPDATE distillation_candidates SET status = 'approved', reviewed_by = ?, reviewed_at = ?, materialized_path = ?
            WHERE id = ?
          `).run(caller.userId, reviewedAt, target, id);
          return { ok: true, id, decision };
        }

        const { anchor } = request.input;
        const item = db.prepare<[string], EvidenceRow>(`
          SELECT anchor, kind, title, summary, keywords, generalizable FROM evidence_docs
          WHERE anchor = ? COLLATE NOCASE AND world_id IS NULL AND (collection_id IS NULL OR collection_id = 'project:cat-cafe')
        `).get(anchor);
        if (request.operation === 'distillation.mark_generalizable') {
          if (!item) return { status: 404, error: `Anchor "${anchor}" not found` };
          const { generalizable } = request.input;
          if (generalizable && !distillable.has(item.kind)) {
            return { status: 400, error: `Item kind "${item.kind}" cannot be marked generalizable (allowed: lesson, decision)` };
          }
          db.prepare('UPDATE evidence_docs SET generalizable = ? WHERE anchor = ?').run(Number(generalizable), item.anchor);
          return { ok: true, anchor, generalizable };
        }

        db.exec(`
          CREATE TABLE IF NOT EXISTS distillation_candidates (
            id TEXT PRIMARY KEY, anchor TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending',
            evidence_json TEXT NOT NULL, project_path TEXT, nominated_at TEXT NOT NULL,
            reviewed_by TEXT, reviewed_at TEXT, materialized_path TEXT
          )
        `);
        const before = db.prepare<[string], CandidateRow>('SELECT id, anchor, status FROM distillation_candidates WHERE anchor = ?').get(anchor);
        if (before && before.status !== 'rejected') return { id: before.id, status: before.status, anchor: before.anchor };
        if (!item) return { status: 400, error: `Anchor "${anchor}" not found` };
        if (!item.generalizable) return { status: 400, error: `Item "${anchor}" is not marked as generalizable` };
        if (!distillable.has(item.kind)) {
          return { status: 400, error: `Item kind "${item.kind}" is not distillable (allowed: lesson, decision)` };
        }
        const deidentifier = new DeidentificationService(request.input.projectPath, { personNames: request.input.personNames });
        const evidence = deidentifier.sanitize({
          anchor: item.anchor, title: item.title, kind: item.kind,
          summary: item.summary ?? undefined,
          keywords: item.keywords ? JSON.parse(item.keywords) as string[] : undefined,
        });
        const id = randomUUID();
        db.prepare(`
          INSERT INTO distillation_candidates(id, anchor, status, evidence_json, project_path, nominated_at)
          VALUES (?, ?, 'pending', ?, ?, ?)
          ON CONFLICT (anchor) DO UPDATE SET id = excluded.id, status = excluded.status,
            evidence_json = excluded.evidence_json, project_path = excluded.project_path, nominated_at = excluded.nominated_at,
            reviewed_by = NULL, reviewed_at = NULL, materialized_path = NULL
          WHERE distillation_candidates.status = 'rejected'
        `).run(id, anchor, JSON.stringify(evidence), request.input.projectPath, new Date().toISOString());
        return { id, status: 'pending', anchor };
      });
    },
  };
}

/** A projection must never alias a canonical database owned by a different lane. */
export function openKnowledgeProjection(path: string, otherPaths: readonly string[]): Database.Database {
  if (path !== ':memory:') {
    const target = statSync(path, { bigint: true });
    for (const other of otherPaths) {
      if (other === ':memory:') continue;
      const canonical = statSync(other, { bigint: true });
      if (target.dev === canonical.dev && target.ino === canonical.ino) {
        throw new Error('Global knowledge must use a separate database');
      }
    }
  }
  const db = new Database(path, {
    nativeBinding: memorySqliteBinding(), fileMustExist: path !== ':memory:',
  });
  db.pragma('busy_timeout = 5000');
  loadMemoryVectorExtension(db);
  return db;
}

function resolveDistilledTruthRoot(dataDir: string): string {
  const root = join(realpathSync(dataDir), 'distilled-truths');
  const entry = lstatSync(root, { throwIfNoEntry: false });
  if (!entry) mkdirSync(root);
  else if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Invalid distilled truth root');
  return root;
}

function formatDistilledTruth(row: CandidateRow, evidence: DeidentifiedEvidence, reviewer: string, date: string): string {
  const scalar = (value: string) => value.replace(/[\r\n]/gu, ' ');
  return [
    '---',
    'type: distilled',
    `kind: ${scalar(evidence.original.kind)}`,
    `source_anchor: ${scalar(row.anchor)}`,
    `approved_by: ${scalar(reviewer)}`,
    `approved_at: ${date}`,
    `candidate_id: ${row.id}`,
    ...(evidence.sanitizedKeywords.length > 0 ? [`keywords: [${evidence.sanitizedKeywords.map(scalar).join(', ')}]`] : []),
    '---',
    '',
    `# ${evidence.sanitizedTitle}`,
    '',
    evidence.sanitizedSummary,
    '',
  ].join('\n');
}
