import type { EvidenceSearchItem } from '@clowder-ai/plugin-memory-contract/search';
import { checkDiscoveryLifetime } from '../knowledge-discovery.js';
import type { EvidenceConventionGraph } from './evidence-convention-graph.js';

type Target = { kind: 'doc'; sourcePath: string; anchor?: string } | { kind: 'thread'; threadId: string };
type ExpansionKind = 'frontmatter-alias' | 'source-thread' | 'convention-edge';
type Gate = 'eligible' | 'opt_out' | 'exact_thread_filter' | 'no_results' | 'expansion_error';
type Meter = { probed: number; added: number; deduped: number };
export interface EvidenceExpansionHint {
  anchor: string;
  title: string;
  kind: string;
  targetRef: Target;
  sourcePath?: string;
  provenance: {
    source: ExpansionKind;
    via: string;
    edgeStrength: 'heuristic' | 'static';
  };
}
type Lifetime = { signal?: AbortSignal; deadlineAt?: number };
type EvidenceSeed = { item: EvidenceSearchItem; sourceIds?: string[] };
type Probe = (
  query: string,
  scope: 'docs' | 'threads',
  threadId?: string,
) => Promise<{
  results: EvidenceSearchItem[];
  retain(item: EvidenceSearchItem): Promise<boolean>;
}>;
type Hint = { hint: EvidenceExpansionHint; retain?: () => Promise<boolean> };

const MAX_SEEDS = 3;
const MAX_HINTS_PER_SOURCE = 3;
const MAX_PROBES_PER_SOURCE = 5;
const sectionLabels = new Set([
  '背景',
  '验收',
  '风险',
  '概述',
  '总结',
  '参考',
  '实现',
  '测试',
  'summary',
  'background',
  'references',
  'overview',
  'testing',
  'risks',
  'acceptance',
]);
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

function hasExpansionEvidence(item: EvidenceSearchItem, term: string) {
  const query = normalize(term);
  const anchor = normalize(item.anchor);
  return (
    anchor === query ||
    query.split(/[^\p{L}\p{N}:._/-]+/u).includes(anchor) ||
    normalize(item.title) === query ||
    (query.length >= 2 &&
      [
        item.title,
        item.summary ?? '',
        ...(item.keywords ?? []),
        ...(item.passages ?? []).map(({ content }) => content),
      ].some((field) => normalize(field).includes(query)))
  );
}

export async function expandEvidence(options: {
  query: string;
  seeds: EvidenceSeed[];
  disabled?: boolean;
  exactThread?: boolean;
  graph?: () => Promise<EvidenceConventionGraph | undefined>;
  probe: Probe;
  lifetime: Lifetime;
  retainSeed?(item: EvidenceSearchItem): Promise<boolean>;
}) {
  const emptyMeter = (): Meter => ({ probed: 0, added: 0, deduped: 0 });
  const keyword = emptyMeter();
  const sourceThread = emptyMeter();
  const conventionEdge = {
    attempted: false,
    added: 0,
    deduped: 0,
    staleSkipped: 0,
  };
  const candidates: Hint[] = [];
  const metadata = (gateReason: Gate, hints: EvidenceExpansionHint[] = []) => ({
    schemaVersion: 1 as const,
    cohort: 'natural_topk' as const,
    sourceRevision: 'f332-discovery-v1' as const,
    eligible: gateReason === 'eligible' || gateReason === 'expansion_error',
    gateReason,
    followupWindow: {
      maxToolDistance: 20 as const,
      maxWallClockMs: 300_000 as const,
    },
    attempted: gateReason === 'eligible' || gateReason === 'expansion_error',
    keyword,
    sourceThread,
    conventionEdge,
    presented: hints.length,
    hints: hints.map(({ anchor, targetRef }) => ({ anchor, targetRef })),
  });
  const reason = options.exactThread
    ? 'exact_thread_filter'
    : options.disabled
      ? 'opt_out'
      : options.seeds.length === 0
        ? 'no_results'
        : undefined;
  if (reason) return { expansionHints: [], expansionMeta: metadata(reason) };
  const check = () => checkDiscoveryLifetime(options.lifetime);
  const seeds = options.seeds.slice(0, MAX_SEEDS);
  const seen = new Set(options.seeds.map(({ item }) => item.anchor.toLowerCase()));
  async function linkedSeed(predicate: (seed: EvidenceSeed) => boolean) {
    return options.retainSeed
      ? (await Promise.all(seeds.filter(predicate).map(({ item }) => options.retainSeed!(item)))).some(Boolean)
      : true;
  }
  const add = (
    item: Pick<EvidenceSearchItem, 'anchor' | 'title' | 'kind' | 'sourcePath'>,
    targetRef: Target,
    provenance: EvidenceExpansionHint['provenance'],
    meter: { added: number; deduped: number },
    retain?: () => Promise<boolean>,
  ) => {
    const key = item.anchor.toLowerCase();
    if (seen.has(key)) {
      meter.deduped++;
      return;
    }
    seen.add(key);
    candidates.push({
      hint: {
        anchor: item.anchor,
        title: item.title,
        kind: item.kind,
        ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
        targetRef,
        provenance,
      },
      retain,
    });
    meter.added++;
  };
  try {
    const query = normalize(options.query);
    const keywords = new Set(
      seeds
        .flatMap(({ item }) => item.keywords ?? [])
        .filter((term) => {
          const word = normalize(term);
          return word.length >= 2 && !sectionLabels.has(word) && (query.includes(word) || word.includes(query));
        }),
    );
    for (const word of keywords) {
      check();
      if (keyword.added >= MAX_HINTS_PER_SOURCE || keyword.probed >= MAX_PROBES_PER_SOURCE) break;
      keyword.probed++;
      const found = await options.probe(word, 'docs');
      for (const item of found.results) {
        if (keyword.added >= MAX_HINTS_PER_SOURCE) break;
        if (!item.sourcePath || !hasExpansionEvidence(item, word)) continue;
        add(
          item,
          { kind: 'doc', sourcePath: item.sourcePath, anchor: item.anchor },
          {
            source: 'frontmatter-alias',
            via: 'keyword:' + word,
            edgeStrength: 'heuristic',
          },
          keyword,
          async () =>
            (await found.retain(item)) && (await linkedSeed(({ item }) => item.keywords?.includes(word) ?? false)),
        );
      }
    }
    const pattern = /(?:thread-)?thread_[a-z0-9_-]+|thread-[a-z0-9_-]+/gi;
    const sourceRefs = ({ item, sourceIds }: EvidenceSeed) => [
      ...(sourceIds ?? []).flatMap((value) => value.match(pattern) ?? []),
      ...(item.summary?.match(pattern) ?? []),
    ];
    const refs = new Set(seeds.flatMap(sourceRefs));
    for (const ref of refs) {
      check();
      if (sourceThread.added >= MAX_HINTS_PER_SOURCE || sourceThread.probed >= MAX_PROBES_PER_SOURCE) break;
      sourceThread.probed++;
      const threadId = ref.replace(/^thread-/iu, '');
      const found = await options.probe('thread-' + threadId, 'threads', threadId);
      const item = found.results.find((row) => row.kind === 'thread' && row.anchor === 'thread-' + threadId);
      if (item)
        add(
          item,
          { kind: 'thread', threadId },
          { source: 'source-thread', via: ref, edgeStrength: 'heuristic' },
          sourceThread,
          async () => (await found.retain(item)) && (await linkedSeed((seed) => sourceRefs(seed).includes(ref))),
        );
    }
    const graph = await options.graph?.();
    check();
    if (graph) {
      conventionEdge.attempted = true;
      for (const { item: seed } of seeds) {
        for (const sibling of graph(seed.anchor)) {
          check();
          if (conventionEdge.added >= MAX_HINTS_PER_SOURCE) break;
          const provenance = {
            source: 'convention-edge' as const,
            via: seed.anchor + ' → ' + sibling.anchor,
            edgeStrength: 'static' as const,
          };
          if (!sibling.sourcePath) {
            add(
              sibling,
              { kind: 'doc', sourcePath: '', anchor: sibling.anchor },
              provenance,
              conventionEdge,
              () => options.retainSeed?.(seed) ?? Promise.resolve(true),
            );
            continue;
          }
          if (seen.has(sibling.anchor.toLowerCase())) {
            conventionEdge.deduped++;
            continue;
          }
          const found = await options.probe(sibling.anchor, 'docs');
          const item = found.results.find(
            (row) => row.sourcePath?.replace(/^docs\//u, '') === sibling.sourcePath!.replace(/^docs\//u, ''),
          );
          if (!item) {
            conventionEdge.staleSkipped++;
            continue;
          }
          add(
            sibling,
            {
              kind: 'doc',
              sourcePath: sibling.sourcePath,
              anchor: item.anchor,
            },
            provenance,
            conventionEdge,
            async () => (await found.retain(item)) && ((await options.retainSeed?.(seed)) ?? true),
          );
        }
        if (conventionEdge.added >= MAX_HINTS_PER_SOURCE) break;
      }
    }
    const hints: EvidenceExpansionHint[] = [];
    for (const { hint, retain } of candidates) {
      if (!retain || (await retain())) hints.push(hint);
      else {
        const meter =
          hint.provenance.source === 'frontmatter-alias'
            ? keyword
            : hint.provenance.source === 'source-thread'
              ? sourceThread
              : conventionEdge;
        meter.added--;
      }
      check();
    }
    return {
      expansionHints: hints,
      expansionMeta: metadata('eligible', hints),
    };
  } catch {
    check();
    Object.assign(keyword, emptyMeter());
    Object.assign(sourceThread, emptyMeter());
    Object.assign(conventionEdge, {
      attempted: false,
      added: 0,
      deduped: 0,
      staleSkipped: 0,
    });
    return { expansionHints: [], expansionMeta: metadata('expansion_error') };
  }
}
