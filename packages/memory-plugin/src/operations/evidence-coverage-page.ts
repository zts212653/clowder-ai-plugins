import { createHash } from 'node:crypto';
import type { EvidenceCoverageDispatch, EvidenceCoverageResult } from '@clowder-ai/plugin-memory-contract/search';

export type CoverageMatrixItem = EvidenceCoverageResult['matrix'][number];
export type CoverageSource = CoverageMatrixItem['source'];
export type CoverageRequest = EvidenceCoverageDispatch['input']['options'];
export type CoverageScope = EvidenceCoverageResult['contract']['executed']['scopes'][number];
export type CoverageMode = CoverageRequest['mode'];
export const coverageQuota = {
  docs: 25,
  threads: 20,
  'convention-graph': 10,
} as const;
export const coverageHorizon = 50;

const responseBudget = 24_000;
const within = (item: unknown, size: number) => JSON.stringify(item).length <= size;

function placeholder(item: CoverageMatrixItem): CoverageMatrixItem {
  const identityDigest = createHash('sha256')
    .update([item.source, item.kind, item.anchor].join('\0'))
    .digest('hex')
    .slice(0, 16);
  const { drillDown } = item;
  const base: CoverageMatrixItem = {
    anchor: 'oversize:' + identityDigest,
    title: 'Oversize evidence ' + identityDigest,
    kind: item.kind,
    matchType: item.matchType,
    retrievalScore: item.retrievalScore,
    source: item.source,
    representation: 'oversize-placeholder',
    identityDigest,
  };
  const readRef = item.readRef && within({ ...base, readRef: item.readRef }, 384) ? item.readRef : undefined;
  const fit = { ...base, ...(readRef ? { readRef } : {}), drillDown };
  return drillDown && within(drillDown, 384) && within(fit, 512)
    ? fit
    : {
        ...base,
        ...(readRef ? { readRef } : {}),
        drillUnavailable: {
          code:
            drillDown || (item.readRef && !readRef)
              ? 'drill-exceeds-placeholder-budget'
              : 'source-reference-unavailable',
        },
      };
}

export function fitCoveragePage(
  query: string,
  requested: CoverageRequest,
  scopes: CoverageScope[],
  available: CoverageMatrixItem[],
  latency: EvidenceCoverageResult['contract']['latency'],
  degraded: Array<{ source: CoverageSource; reason: string }>,
) {
  const { limit, offset } = requested;
  const matrix = available.slice(offset, offset + limit).map((item) =>
    item.title.length <= 2_000
      ? item
      : {
          ...item,
          title: item.title.slice(0, 1_950) + '… [title truncated; use drillDown for source]',
        },
  );
  let budgetTruncated = false;
  function page(): EvidenceCoverageResult {
    const nextOffset = offset + matrix.length;
    const omittedItems = Math.max(available.length - nextOffset, 0);
    const hasMore = omittedItems > 0;
    const oversizeItems = matrix.filter(({ representation }) => representation === 'oversize-placeholder').length;
    const sourceCount = (source: CoverageSource, cap: number) => ({
      count: matrix.filter((item) => item.source === source).length,
      cap,
    });
    const response = {
      budgetChars: responseBudget as 24_000,
      serializedChars: 0,
      truncated: budgetTruncated || oversizeItems > 0,
      omittedItems,
      oversizeItems,
      hasMore,
      ...(hasMore
        ? {
            drillDown: {
              tool: 'cat_cafe_search_evidence' as const,
              params: {
                query,
                intent: 'coverage',
                scope: requested.scope,
                mode: requested.mode,
                limit: String(limit),
                coverage_offset: String(nextOffset),
              },
            },
          }
        : {}),
    };
    const result = {
      query,
      totalHits: matrix.length,
      matrix,
      bySource: {
        docs: sourceCount('docs', scopes.includes('docs') ? Math.min(limit, coverageQuota.docs) : 0),
        threads: sourceCount('threads', scopes.includes('threads') ? Math.min(limit, coverageQuota.threads) : 0),
        conventionGraph: sourceCount(
          'convention-graph',
          requested.scope === 'all' ? coverageQuota['convention-graph'] : 0,
        ),
      },
      gaps: [] as string[],
      ...(degraded.length > 0 ? { degraded } : {}),
      contract: {
        requested,
        executed: { scopes, mode: requested.mode, limit },
        latency,
        response,
      },
    };
    let serializedChars = JSON.stringify(result).length;
    while (serializedChars !== response.serializedChars) {
      response.serializedChars = serializedChars;
      serializedChars = JSON.stringify(result).length;
    }
    return result;
  }

  for (;;) {
    const result = page();
    if (result.contract.response.serializedChars <= responseBudget || matrix.length === 0) return result;
    if (matrix.length === 1 && !matrix[0]?.representation) matrix[0] = placeholder(matrix[0]!);
    else matrix.pop();
    budgetTruncated = true;
  }
}
