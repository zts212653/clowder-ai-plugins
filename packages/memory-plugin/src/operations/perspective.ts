import { dirname } from 'node:path';

import { perspectiveRunSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type Database from 'better-sqlite3';
import { z } from 'zod';

import { getEvidenceReadRef } from '../governance/governance-source-files.js';
import { PerspectivePlanLoader } from '../governance/PerspectivePlanLoader.js';
import { PerspectiveRunner } from '../governance/PerspectiveRunner.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { SearchOperations } from './search.js';

const readers = new Set([
  'cat_cafe_get_thread_context', 'cat_cafe_read_session_digest', 'cat_cafe_read_session_events',
  'cat_cafe_read_invocation_detail', 'cat_cafe_read_file_slice', 'cat_cafe_search_evidence',
]);
const readPointer = z.object({ tool: z.string(), params: z.record(z.unknown()), hint: z.string() });

export async function dispatchPerspective(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  search: SearchOperations,
  project: { docsRoot: string; ownerUserId: string },
  value: unknown,
) {
  const { input } = perspectiveRunSchema.parse(value);
  const caller = await source.caller();
  if (caller.userId !== project.ownerUserId) return { status: 403, error: 'The configured owner is required' };
  const planId = `${input.featureId}/${input.slug}`;
  let loaded: Awaited<ReturnType<PerspectivePlanLoader['loadById']>>;
  try {
    loaded = await new PerspectivePlanLoader({ repoRoot: dirname(project.docsRoot) }).loadById(planId);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { status: 404, error: `Perspective plan not found: ${planId}` };
    }
    return { status: 400, error: error instanceof Error ? error.message : String(error) };
  }
  if (loaded.plan.steps.some((step) => step.type === 'graph_resolve' ||
    (step.type === 'search_evidence' && ((step.dimension && step.dimension !== 'project') ||
      step.collections?.some((id) => id !== 'project:cat-cafe'))))) {
    return { status: 503, error: 'This perspective requires a collection or graph resolver' };
  }
  const statement = db.prepare<[string], {
    kind: string; source_path: string | null; drill_down_json: string | null;
  }>(`
    SELECT kind, source_path, drill_down_json FROM evidence_docs WHERE anchor = ?
    AND world_id IS NULL AND (collection_id IS NULL OR collection_id = 'project:cat-cafe')
  `);
  const runner = new PerspectiveRunner({
    async searchEvidence(query, options) {
      const { hits, degraded, degradeReason, effectiveMode } = await search.query({ query, options });
      await source.assertCurrent();
      return {
        items: hits.flatMap((hit) => {
          const row = statement.get(hit.anchor);
          if (!row) return [];
          const parsed = readPointer.safeParse(row.drill_down_json ? JSON.parse(row.drill_down_json) : undefined);
          const drillDown = parsed.success ? parsed.data : undefined;
          return [{
            anchor: hit.anchor,
            title: hit.title,
            summary: hit.snippet,
            ...(row.source_path ? { sourcePath: row.source_path } : {}),
            ...(drillDown ? { drillDown } : {}),
            readRef: getEvidenceReadRef({ kind: row.kind, sourcePath: row.source_path, drillDown, docsRoot: project.docsRoot }),
          }];
        }),
        meta: { degraded, degradeReason, effectiveMode },
      };
    },
    async openAnchor(candidate) {
      await source.assertCurrent();
      if (candidate.readRef) return {
        anchor: candidate.anchor,
        status: 'route_identified',
        tool: 'cat_cafe_read_memory',
        readRef: candidate.readRef,
        content: 'Pass the complete readRef to cat_cafe_read_memory; this route has not read its source.',
      };
      const drillDown = candidate.drillDown;
      if (!drillDown) throw new Error(`Unsupported anchor type: ${candidate.anchor} has no drillDown hint`);
      if (!readers.has(drillDown.tool)) throw new Error(`Unsupported typed reader: ${drillDown.tool}`);
      return { anchor: candidate.anchor, status: 'route_identified', tool: drillDown.tool, content: drillDown.hint };
    },
  });
  await source.assertCurrent();
  return runner.run(loaded.plan, { actorCatId: caller.viewer.type === 'cat' ? caller.viewer.catId : input.actorCatId ?? 'unknown' });
}
