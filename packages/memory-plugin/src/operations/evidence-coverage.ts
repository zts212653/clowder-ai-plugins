import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import type { EvidenceSearchItem, EvidenceSearchResult } from '@clowder-ai/plugin-memory-contract/search';
import { readEvidenceConventionGraph } from './evidence-convention-graph.js';
import {
  type CoverageMatrixItem,
  type CoverageMode,
  type CoverageRequest,
  type CoverageScope,
  type CoverageSource,
  coverageHorizon,
  coverageQuota,
  fitCoveragePage,
} from './evidence-coverage-page.js';

type Seed = { item: EvidenceSearchItem; sourceIds?: string[] };
type Lookup = (
  query: string,
  scope: CoverageScope,
  mode: CoverageMode,
  limit: number,
  deadlineAt: number,
  signal: AbortSignal,
  threadId?: string,
) => Promise<{
  seeds: Seed[];
  meta: EvidenceSearchResult['meta'];
  retain(item: EvidenceSearchItem): Promise<boolean>;
}>;
type Entry = { item: CoverageMatrixItem; retain: () => Promise<boolean> };
const budgetMs = 15_000;
const reserveMs = 1_000;
const lookupLimit = 20;
const threadRefPattern = /(?:thread-)?thread_[a-z0-9_-]+|thread-[a-z0-9_-]+/gi;

export async function searchEvidenceCoverage(
  query: string,
  requested: CoverageRequest,
  lookup: Lookup,
  options: {
    projectRoot?: string;
    signal?: AbortSignal;
    assertCurrent(): Promise<void>;
  },
) {
  const startedAt = Date.now();
  const deadlineAt = startedAt + budgetMs;
  const workDeadline = deadlineAt - reserveMs;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new DOMException('Coverage latency budget exceeded', 'TimeoutError')),
    Math.max(0, workDeadline - Date.now()),
  );
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const scopes: CoverageScope[] = requested.scope === 'all' ? ['docs', 'threads'] : [requested.scope];
  const degraded: Array<{ source: CoverageSource; reason: string }> = [];
  const timedOut = new Set<CoverageSource>();
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let expansions = 0;

  async function stage<T>(source: CoverageSource, work: () => Promise<T>): Promise<T | undefined> {
    await setImmediate();
    options.signal?.throwIfAborted();
    if (Date.now() >= workDeadline && !signal.aborted) controller.abort();
    if (signal.aborted) {
      timedOut.add(source);
      return undefined;
    }
    let onAbort: (() => void) | undefined;
    try {
      const stopped = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const value = await Promise.race([stopped, work()]);
      options.signal?.throwIfAborted();
      if (signal.aborted) {
        timedOut.add(source);
        return undefined;
      }
      return value;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!controller.signal.aborted && Date.now() < workDeadline) throw error;
      timedOut.add(source);
      return undefined;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  function add(
    items: Seed[],
    source: CoverageSource,
    matchType: CoverageMatrixItem['matchType'],
    limit: number,
    retain: (item: EvidenceSearchItem) => Promise<boolean>,
    expansionProvenance?: CoverageMatrixItem['expansionProvenance'],
  ) {
    let added = 0;
    for (const { item } of items) {
      if (added >= limit || entries.length >= coverageHorizon) break;
      const key = item.anchor.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        item: {
          anchor: item.anchor,
          kind: item.kind,
          title: item.title,
          retrievalScore: item.retrievalScore,
          sourcePath: item.sourcePath,
          readRef: item.readRef,
          drillDown: item.drillDown,
          source,
          matchType,
          ...(expansionProvenance ? { expansionProvenance } : {}),
        },
        retain: () => retain(item),
      });
      added++;
    }
    return added;
  }

  const probe = (term: string, scope: CoverageScope, mode: CoverageMode, limit: number, threadId?: string) =>
    stage(scope, () => lookup(term, scope, mode, limit, workDeadline, signal, threadId));

  delay.enable();
  try {
    await options.assertCurrent();
    const direct = await Promise.all(
      scopes.map(async (scope) => ({
        scope,
        found: await probe(query, scope, requested.mode, coverageHorizon),
      })),
    );
    for (const { scope, found } of direct) {
      if (!found) continue;
      add(found.seeds, scope, 'direct', coverageQuota[scope], found.retain);
      if (found.meta.degraded && found.meta.degradeReason)
        degraded.push({ source: scope, reason: found.meta.degradeReason });
    }

    const docSet = direct.find(({ scope }) => scope === 'docs')?.found;
    const threadSet = direct.find(({ scope }) => scope === 'threads')?.found;
    const aliases = new Set(docSet?.seeds.flatMap(({ item }) => item.keywords ?? []));
    for (const term of aliases) {
      if (!docSet || timedOut.size || expansions >= lookupLimit || entries.length >= coverageHorizon) break;
      expansions++;
      const matches = await probe(term, 'docs', 'lexical', 5);
      if (matches) {
        const seeds = docSet.seeds.filter(({ item }) => item.keywords?.includes(term));
        add(
          matches.seeds,
          'docs',
          'alias',
          coverageHorizon,
          async (item) =>
            (await matches.retain(item)) &&
            (await Promise.all(seeds.map((seed) => docSet.retain(seed.item)))).some(Boolean),
          {
            source: 'frontmatter-alias',
            via: 'keyword:' + term,
            edgeStrength: 'heuristic',
          },
        );
      }
    }

    const threadRefs = new Map<string, Array<() => Promise<boolean>>>();
    if (scopes.includes('threads') && !timedOut.size) {
      for (const { found } of direct) {
        if (!found) continue;
        for (const { item, sourceIds } of found.seeds) {
          for (const ref of new Set(
            [...(sourceIds ?? []), item.summary ?? ''].flatMap((value) => value.match(threadRefPattern) ?? []),
          )) {
            const grants = threadRefs.get(ref) ?? [];
            grants.push(() => found.retain(item));
            threadRefs.set(ref, grants);
          }
        }
      }
    }
    for (const [ref, seeds] of threadRefs) {
      if (timedOut.size || expansions >= lookupLimit || entries.length >= coverageHorizon) break;
      expansions++;
      const threadId = ref.replace(/^thread-/iu, '');
      const matches = await probe('thread-' + threadId, 'threads', 'lexical', 3, threadId);
      if (matches)
        add(
          matches.seeds,
          'threads',
          'source-thread',
          coverageHorizon,
          async (item) =>
            (await matches.retain(item)) && (await Promise.all(seeds.map((keep) => keep()))).some(Boolean),
          { source: 'source-thread', via: ref, edgeStrength: 'heuristic' },
        );
    }

    if (requested.scope === 'all' && !timedOut.size && entries.length < coverageHorizon) {
      const root = options.projectRoot;
      const graph = root ? await stage('convention-graph', () => readEvidenceConventionGraph(root)) : undefined;
      if (!graph && !timedOut.size)
        degraded.push({
          source: 'convention-graph',
          reason: 'convention graph unavailable',
        });
      let capacity: number = coverageQuota['convention-graph'];
      for (const { found } of direct) {
        if (!found || !graph) continue;
        for (const seed of found.seeds) {
          for (const node of graph(seed.item.anchor)) {
            if (timedOut.size || capacity === 0 || entries.length >= coverageHorizon) break;
            if (seen.has(node.anchor.toLowerCase())) continue;
            let retainNode: (() => Promise<boolean>) | undefined;
            if (node.sourcePath) {
              const matches = await probe(node.anchor, 'docs', 'lexical', 3);
              const target = matches?.seeds.find(
                ({ item }) => item.sourcePath === node.sourcePath?.replace(/^docs\//u, ''),
              );
              if (!matches || !target) continue;
              retainNode = () => matches.retain(target.item);
            }
            capacity -= add(
              [
                {
                  item: {
                    anchor: node.anchor,
                    title: node.title,
                    kind: node.kind,
                    updatedAt: '',
                    status: 'active',
                  },
                },
              ],
              'convention-graph',
              'convention',
              1,
              async () => ((await retainNode?.()) ?? true) && (await found.retain(seed.item)),
              {
                source: 'convention-edge',
                via: seed.item.anchor + ' → ' + node.anchor,
                edgeStrength: 'static',
              },
            );
          }
        }
      }
    }

    const admitted: Array<CoverageMatrixItem | undefined> = new Array(entries.length);
    let finalTimer: ReturnType<typeof setTimeout> | undefined;
    let finalAbort: (() => void) | undefined;
    try {
      const finalLimit = new Promise<boolean>((resolve) => {
        finalTimer = setTimeout(() => resolve(false), Math.max(0, deadlineAt - Date.now()));
        finalAbort = () => resolve(false);
        options.signal?.addEventListener('abort', finalAbort, { once: true });
      });
      const checking = Promise.all(
        entries.map(async ({ item, retain }, i) => {
          if (await retain()) admitted[i] = item;
        }),
      ).then(() => true);
      if (!(await Promise.race([checking, finalLimit]))) scopes.forEach((scope) => timedOut.add(scope));
    } finally {
      clearTimeout(finalTimer);
      if (finalAbort) options.signal?.removeEventListener('abort', finalAbort);
    }
    await options.assertCurrent();
    options.signal?.throwIfAborted();
    const byAdmission = admitted.flatMap((item) => item ?? []);
    if (controller.signal.aborted && !timedOut.size) scopes.forEach((scope) => timedOut.add(scope));
    for (const source of timedOut)
      degraded.push({
        source,
        reason: 'coverage latency budget exceeded (' + budgetMs + 'ms)',
      });
    return fitCoveragePage(
      query,
      requested,
      scopes,
      byAdmission,
      {
        budgetMs,
        elapsedMs: Date.now() - startedAt,
        timedOut: timedOut.size > 0,
        eventLoopLagMaxMs: delay.max / 1e6,
        abortPropagated: controller.signal.aborted,
      },
      degraded,
    );
  } finally {
    clearTimeout(timeout);
    delay.disable();
  }
}
