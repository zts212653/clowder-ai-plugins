import { dirname } from 'node:path';

import { governanceDispatchSchema } from '@clowder-ai/plugin-memory-contract/governance';

import { ContradictionDetector } from '../governance/f163-contradiction-detector.js';
import { DuplicateScanner } from '../governance/f163-duplicate-scanner.js';
import { F163ExperimentLogger } from '../governance/f163-experiment-logger.js';
import { generateHealthReport } from '../governance/f163-health-report.js';
import { queryReviewQueue } from '../governance/f163-review-queue.js';
import { computeVariantId, freezeFlags, getOrAssignCohort } from '../governance/f163-types.js';
import { applyOrphanRepair, dryRunOrphanRepair } from '../governance/f188-orphan-edge-repair.js';
import { computeLibraryHealth } from '../governance/f188-library-health.js';
import { gatherDiskAnchors, getEvidenceReadRef, readMarkerStatus } from '../governance/governance-source-files.js';
import type { SearchOperations } from './search.js';
import { executeVerificationAction } from '../governance/f188-verification-workflow.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';

const authorityLevels = ['observed', 'candidate', 'validated', 'constitutional'] as const;
type Authority = (typeof authorityLevels)[number];

export async function dispatchGovernance(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  ownerUserId: string,
  value: unknown,
  project: { docsRoot: string; roadmapPath?: string; homeProjectPath?: string },
  search: SearchOperations,
) {
  const request = governanceDispatchSchema.parse(value);
  const caller = await source.caller();
  if (caller.userId !== ownerUserId || (caller.viewer.type !== 'user' && request.operation !== 'f163.verification.action')) {
    return { status: 403, error: 'The configured owner is required' };
  }
  await source.assertCurrent();
  const { db } = storage;
  const write = <T>(work: () => T) => storage.runWrite(async () => {
    await source.assertCurrent();
    return db.transaction(work)();
  });
  const flags = freezeFlags();

  switch (request.operation) {
    case 'f163.search_experiment': {
      const { threadId, flags: effectiveFlags, capture } = request.input;
      const currentVariant = computeVariantId(effectiveFlags);
      return write(() => {
        const variantId = threadId ? getOrAssignCohort(db, threadId, currentVariant) : currentVariant;
        if (capture && Object.values(effectiveFlags).some((flag) => flag !== 'off')) {
          const logger = new F163ExperimentLogger(db);
          logger.logSearch(variantId, effectiveFlags, capture.search, { origin: capture.origin });
          if (capture.rerank) {
            logger.logSalienceRerank(variantId, effectiveFlags, {
              query: capture.search.query,
              resultCount: capture.search.resultCount,
              salienceRerank: capture.rerank,
            });
          }
        }
        return { variantId };
      });
    }
    case 'f163.health_report':
      return {
        ...generateHealthReport(db),
        ...computeLibraryHealth(db, { docsRoot: project.docsRoot, repoRoot: dirname(project.docsRoot), markers: readMarkerStatus(project.docsRoot) }),
      };
    case 'f163.maintenance': {
      const report = generateHealthReport(db);
      const health = computeLibraryHealth(db, {
        docsRoot: project.docsRoot, repoRoot: project.homeProjectPath ?? dirname(project.docsRoot), markers: [],
      });
      const checks = [
        { key: 'constitutional', label: '核心规则播种', count: report.totalDocs > 0 && !report.byAuthority.constitutional ? 1 : 0 },
        { key: 'contradictions', label: '待核对的矛盾', count: report.contradictions.unresolved },
        { key: 'overdue', label: '审核已逾期的文档', count: report.staleReview.overdue },
        { key: 'unverified', label: '没有验证记录的文档', count: report.unverified },
        { key: 'stale', label: '源文件已不在的文档', count: health.staleAnchors.count },
        { key: 'orphan', label: '指向不存在文档的关系', count: health.orphanEdges.count },
      ];
      return {
        checks, pendingChecks: checks.filter(({ count }) => count > 0).length,
        passedChecks: checks.filter(({ count }) => count === 0).length, generatedAt: report.generatedAt,
      };
    }
    case 'f163.contradictions.check': {
      if (flags.contradictionDetection === 'off') {
        return { status: 403, error: 'contradiction detection is disabled (F163_CONTRADICTION_DETECTION=off)' };
      }
      const detector = new ContradictionDetector({
        search: async (query, kind) => (await search.query({ query, options: { limit: 10 } }, kind)).hits,
      });
      const hits = await detector.check(request.input);
      await write(() => new F163ExperimentLogger(db).log('contradiction_check', computeVariantId(flags), flags, {
        hitsFound: hits.length,
      })).catch(() => undefined);
      return { hits, flags: { contradictionDetection: flags.contradictionDetection } };
    }
    case 'f163.review_queue':
      if (flags.reviewQueue === 'off') return { status: 403, error: 'review queue is disabled (F163_REVIEW_QUEUE=off)' };
      return { items: queryReviewQueue(db), flags: { reviewQueue: flags.reviewQueue } };
    case 'f163.verification.action': {
      const actor = caller.viewer.type === 'cat' ? caller.viewer.catId : caller.userId;
      const result = await write(() => executeVerificationAction(db, { ...request.input, actor }));
      return result.ok
        ? { ok: true, previousStatus: result.previousStatus, newStatus: result.newStatus }
        : { status: 422, error: result.error };
    }
    case 'f163.orphan_edges.dry_run':
      return dryRunOrphanRepair(db, { diskAnchors: gatherDiskAnchors(project) });
    case 'f163.orphan_edges.apply': {
      const diskAnchors = gatherDiskAnchors(project);
      if (!diskAnchors) return { status: 503, error: 'Configured roadmap unavailable for orphan repair' };
      return write(() => {
        const report = dryRunOrphanRepair(db, { diskAnchors });
        return { ...applyOrphanRepair(db, report), report };
      });
    }
    case 'f163.flag_review':
      return write(() => {
        const { anchor, reason } = request.input;
        const doc = db.prepare<[string], { status: string }>('SELECT status FROM evidence_docs WHERE anchor = ?').get(anchor);
        if (!doc) return { status: 404, error: `Anchor not found: ${anchor}` };
        db.prepare("UPDATE evidence_docs SET status = 'review', invalid_at = ? WHERE anchor = ?")
          .run(new Date().toISOString(), anchor);
        return { ok: true, anchor, previousStatus: doc.status, newStatus: 'review', reason };
      });
    case 'f163.promote':
      return write(() => {
        const { anchor, targetAuthority, reason } = request.input;
        const doc = db.prepare<[string], { authority: Authority | null }>('SELECT authority FROM evidence_docs WHERE anchor = ?').get(anchor);
        if (!doc) return { status: 404, error: `Anchor not found: ${anchor}` };
        const currentAuthority = doc.authority ?? 'observed';
        if (targetAuthority === 'constitutional') {
          return { status: 403, error: 'Promotion to constitutional requires operator approval (not yet available via API)' };
        }
        if (authorityLevels.indexOf(targetAuthority) <= authorityLevels.indexOf(currentAuthority)) {
          return { status: 400, error: `Can only promote upward: ${currentAuthority} → ${targetAuthority} is not an upgrade` };
        }
        const now = new Date().toISOString();
        db.prepare('UPDATE evidence_docs SET authority = ?, verified_at = ? WHERE anchor = ?').run(targetAuthority, now, anchor);
        return { ok: true, anchor, previousAuthority: currentAuthority, newAuthority: targetAuthority, reason, verifiedAt: now };
      });
    case 'f163.compress.scan': {
      if (flags.compression === 'off') return { status: 403, error: 'compression is disabled (F163_COMPRESSION=off)' };
      const suggestions = new DuplicateScanner().scan(db, request.input);
      await write(() => new F163ExperimentLogger(db).logCompressionScan(computeVariantId(flags), flags, {
        clustersFound: suggestions.length,
        threshold: request.input.threshold ?? 0.6,
      })).catch(() => undefined);
      return { suggestions, flags: { compression: flags.compression } };
    }
    case 'f163.compress.apply': {
      if (flags.compression !== 'apply') return { status: 403, error: `compression apply requires F163_COMPRESSION=apply, got '${flags.compression}'` };
      const { sourceAnchors, summaryTitle, summarySummary, rationale } = request.input;
      const result = await write(() => {
        const placeholders = sourceAnchors.map(() => '?').join(',');
        const sources = db.prepare<string[], { anchor: string; kind: string; summary_of_anchor: string | null }>(
          `SELECT anchor, kind, summary_of_anchor FROM evidence_docs WHERE anchor IN (${placeholders})${threadRecallDocumentGuard(db, 'evidence_docs.anchor')}`,
        ).all(...sourceAnchors);
        const found = new Set(sources.map((row) => row.anchor));
        const missing = sourceAnchors.filter((anchor) => !found.has(anchor));
        if (missing.length > 0) return { status: 400, error: `Source anchors not found: ${missing.join(', ')}` };
        const cascade = sources.filter((row) => row.summary_of_anchor != null).map((row) => row.anchor);
        if (cascade.length > 0) return { status: 400, error: `cascade compression prohibited: source(s) [${cascade.join(', ')}] are already summaries` };
        const counts = new Map<string, number>();
        for (const { kind } of sources) counts.set(kind, (counts.get(kind) ?? 0) + 1);
        const kind = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'lesson';
        const id = Date.now().toString(36);
        const summaryAnchor = `CS-${id}`;
        db.prepare(`
          INSERT INTO evidence_docs (anchor, kind, status, title, summary, updated_at, authority, activation,
            source_ids, summary_of_anchor, compression_rationale)
          VALUES (?, ?, 'active', ?, ?, ?, 'validated', 'query', ?, ?, ?)
        `).run(summaryAnchor, kind, summaryTitle, summarySummary, new Date().toISOString(), JSON.stringify(sourceAnchors), `sg-${id}`, rationale);
        db.prepare(`UPDATE evidence_docs SET activation = 'backstop' WHERE anchor IN (${placeholders})`).run(...sourceAnchors);
        return { ok: true, summaryAnchor };
      });
      if (!result.summaryAnchor) return result;
      await write(() => new F163ExperimentLogger(db).logCompressionApply(computeVariantId(flags), flags, {
        summaryAnchor: result.summaryAnchor,
        sourceAnchors,
      })).catch(() => undefined);
      return result;
    }
    case 'f163.expand': {
      const { anchor } = request.input;
      const read = db.prepare<[string], EvidenceRow>(
        `SELECT * FROM evidence_docs WHERE anchor = ? COLLATE NOCASE${threadRecallDocumentGuard(db, 'evidence_docs.anchor')}`,
      );
      const row = read.get(anchor);
      if (!row) return { status: 404, error: `Anchor not found: ${anchor}` };
      if (!row.summary_of_anchor) return { status: 400, error: `${anchor} is not a summary (no summary_of_anchor)` };
      const anchors: string[] = row.source_ids ? JSON.parse(row.source_ids) : [];
      return {
        summary: projectEvidence(row, project.docsRoot),
        sources: anchors.flatMap((id) => {
          const item = read.get(id);
          return item ? [projectEvidence(item, project.docsRoot)] : [];
        }),
      };
    }
  }
}

interface EvidenceRow {
  anchor: string;
  kind: string;
  status: string;
  title: string;
  summary: string | null;
  keywords: string | null;
  source_path: string | null;
  source_hash: string | null;
  superseded_by: string | null;
  materialized_from: string | null;
  updated_at: string;
  pack_id: string | null;
  provenance_tier: string | null;
  provenance_source: string | null;
  generalizable: number | null;
  authority: string | null;
  activation: string | null;
  verified_at: string | null;
  source_ids: string | null;
  summary_of_anchor: string | null;
  compression_rationale: string | null;
  contradicts: string | null;
  invalid_at: string | null;
  review_cycle_days: number | null;
  world_id: string | null;
  scene_id: string | null;
  review_status: string | null;
  first_indexed_at: number | null;
  drill_down_json: string | null;
}

function projectEvidence(row: EvidenceRow, docsRoot: string) {
  const drillDown: unknown = row.drill_down_json && JSON.parse(row.drill_down_json);
  return Object.fromEntries(Object.entries({
    anchor: row.anchor,
    kind: row.kind,
    status: row.status,
    title: row.title,
    updatedAt: row.updated_at,
    summary: row.summary,
    keywords: row.keywords && JSON.parse(row.keywords),
    sourcePath: row.source_path,
    sourceHash: row.source_hash,
    supersededBy: row.superseded_by,
    materializedFrom: row.materialized_from,
    packId: row.pack_id,
    provenance: row.provenance_tier && { tier: row.provenance_tier, source: row.provenance_source ?? '' },
    generalizable: row.generalizable == null ? null : row.generalizable === 1,
    authority: row.authority,
    activation: row.activation,
    verifiedAt: row.verified_at,
    sourceIds: row.source_ids && JSON.parse(row.source_ids),
    summaryOfAnchor: row.summary_of_anchor,
    compressionRationale: row.compression_rationale,
    contradicts: row.contradicts && JSON.parse(row.contradicts),
    invalidAt: row.invalid_at,
    reviewCycleDays: row.review_cycle_days,
    worldId: row.world_id,
    sceneId: row.scene_id,
    reviewStatus: row.review_status,
    firstIndexedAt: row.first_indexed_at,
    drillDown,
    readRef: getEvidenceReadRef({ kind: row.kind, sourcePath: row.source_path, drillDown, docsRoot }),
  }).filter(([, value]) => value != null));
}
