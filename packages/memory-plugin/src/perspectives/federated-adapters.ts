import {
  type PerspectiveFederatedSourcePort,
  perspectiveGraphResultSchema,
  perspectiveSearchResultSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import type { PerspectiveRunnerDeps } from '../governance/PerspectiveRunner.js';

const readers = new Set([
  'cat_cafe_get_thread_context',
  'cat_cafe_read_session_digest',
  'cat_cafe_read_session_events',
  'cat_cafe_read_invocation_detail',
  'cat_cafe_read_file_slice',
  'cat_cafe_search_evidence',
]);
const collectionPrefix = 'cat-cafe://collection/';

function graphDrillDown({ anchor, sourcePath, collectionId }: { anchor: string; sourcePath?: string; collectionId?: string }) {
  const path = sourcePath
    ? collectionId && collectionId !== 'project:cat-cafe' && !sourcePath.startsWith(collectionPrefix)
      ? collectionPrefix + encodeURIComponent(collectionId) + '/' +
        sourcePath.split(/[\\/]+/).filter(Boolean).map(encodeURIComponent).join('/')
      : sourcePath
    : (anchor.startsWith('docs/') && anchor.endsWith('.md')) || anchor.startsWith(collectionPrefix) ? anchor : undefined;
  return path
    ? {
        tool: 'cat_cafe_read_file_slice',
        params: { path, startLine: '1', endLine: '120' },
        hint: '打开文件切片：read_file_slice(path="' + path + '", startLine=1, endLine=120)',
      }
    : {
        tool: 'cat_cafe_search_evidence',
        params: { query: anchor, continueGroup: 'graph', graphDepth: '1' },
        hint: '查看图谱节点：search_evidence(query="' + anchor + '", continueGroup="graph", graphDepth=1)',
      };
}

export function createFederatedPerspectiveAdapters(
  source: PerspectiveFederatedSourcePort,
  planId: string,
  assertCurrent: () => Promise<void>,
): Pick<PerspectiveRunnerDeps, 'searchEvidence' | 'resolveGraph' | 'openAnchor'> {
  const resolveGraph = source.resolvePerspectiveGraph?.bind(source);
  return {
    async searchEvidence(query, { scope, mode, depth, limit, dimension, collections, explain }) {
      await assertCurrent();
      const result = await source.searchPerspective({
        planId,
        query,
        options: { scope, mode, depth, limit, dimension, collections, explain },
      });
      await assertCurrent();
      return perspectiveSearchResultSchema.parse(result);
    },
    ...(resolveGraph ? {
      async resolveGraph(anchor: string) {
        await assertCurrent();
        const result = perspectiveGraphResultSchema.parse(await resolveGraph({ planId, anchor }));
        await assertCurrent();
        if (result.status === 'graph')
          return {
            status: 'graph',
            anchor: result.anchor,
            ...(result.readRef ? { readRef: result.readRef } : {}),
            drillDown: graphDrillDown(result),
          };
        if (result.status === 'candidates')
          return {
            status: 'candidates',
            candidates: result.candidates.map((candidate) => ({
              anchor: candidate.anchor,
              ...(candidate.title !== undefined ? { title: candidate.title } : {}),
              ...(candidate.readRef ? { readRef: candidate.readRef } : {}),
              drillDown: graphDrillDown(candidate),
            })),
          };
        return result;
      },
    } : {}),
    openAnchor: createPerspectiveAnchorReader(assertCurrent),
  };
}

export function createPerspectiveAnchorReader(assertCurrent: () => Promise<void>): PerspectiveRunnerDeps['openAnchor'] {
  return async (candidate) => {
    await assertCurrent();
    if (candidate.readRef) return {
      anchor: candidate.anchor,
      status: 'route_identified',
      tool: 'cat_cafe_read_memory',
      readRef: candidate.readRef,
      content: 'Pass the complete readRef to cat_cafe_read_memory; this route has not read its source.',
    };
    const drillDown = candidate.drillDown;
    if (!drillDown) throw new Error('Unsupported anchor type: ' + candidate.anchor + ' has no drillDown hint');
    if (!readers.has(drillDown.tool)) throw new Error('Unsupported typed reader: ' + drillDown.tool);
    return { anchor: candidate.anchor, status: 'route_identified', tool: drillDown.tool, content: drillDown.hint };
  };
}
