import type { LibraryGraphResolution, LibraryGraphResult, LibraryReadDispatch } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { MemoryEmbeddingPort } from '../host-port.js';
import { hasIndexedMatchEvidence } from '../knowledge-match-evidence.js';
import { loadMemoryVectorExtension } from '../open-memory-storage.js';
import { parseKeywordList } from '../operations/fts.js';
import { SearchOperations } from '../operations/search.js';
import {
  baselineLibraryAnchor, homeCollection, type IndexedGraphEdge, type IndexedMount, type IndexedRow, indexedThreadId, libraryGraphEdgeWeight,
  openIndexedLibrary, projectIndexedRow, readIndexedEdges, selectIndexedEvidence, withIndexedLibrary,
} from './indexed-library-read.js';

type GraphInput = Extract<LibraryReadDispatch, { operation: 'library.graph' }>['input'];
type ResolveInput = Extract<LibraryReadDispatch, { operation: 'library.graph.resolve' }>['input'];
type GraphNode = LibraryGraphResult['nodes'][number];
type GraphEdge = LibraryGraphResult['edges'][number];
type Candidate = Extract<LibraryGraphResolution, { status: 'candidates' }>['candidates'][number];
type Entry = { mount: IndexedMount; row: IndexedRow };
type GraphOptions = {
  db?: Database.Database;
  embedding?: MemoryEmbeddingPort;
  threads?: Pick<PluginThreadHost, 'list'>;
  assertCurrent(): Promise<void>;
};
const candidateLimit = 8;
const maxNodes = 50;
const maxEdges = 15;
const labels: Record<string, string> = {
  feature: '功能', decision: '决策', plan: '计划', architecture: '设计规范', spec: '设计规范',
  lesson: '猫的笔记', research: '研究', discussion: '讨论', diary: '日记', 'pack-knowledge': '资料',
};

function indexedAnchor(mount: IndexedMount, anchor: string, home?: Database.Database) {
  return withIndexedLibrary(mount, (db) => selectIndexedEvidence(db, mount).get(anchor, mount.manifest.id), home);
}

function threadAccess(threads: GraphOptions['threads']) {
  const admissions = new Map<string, Promise<boolean>>();
  return (anchor: string, kind?: string) => {
    const id = indexedThreadId(anchor);
    if (!id) return Promise.resolve(kind !== 'thread');
    if (!threads || id.length > 500) return Promise.resolve(false);
    let permitted = admissions.get(id);
    if (!permitted) {
      permitted = threads.list({ threadIds: [id] }).then((rows) => rows.some((row) => row.id === id));
      admissions.set(id, permitted);
    }
    return permitted;
  };
}

function node({ mount, row }: Entry): GraphNode {
  const { readRef, sourcePath } = projectIndexedRow(mount, row);
  return {
    anchor: row.anchor, collectionId: mount.manifest.id, sensitivity: mount.manifest.sensitivity, kind: row.kind,
    displayType: sourcePath?.startsWith('bugs/') ? '缺陷报告' : (labels[row.kind] ?? '文档'),
    title: row.title, redacted: false, ...(readRef ? { readRef } : {}),
  };
}

/** Bounded traversal of the same published indexes used by library search. */
export async function buildLibraryGraph(
  mounts: readonly IndexedMount[],
  input: GraphInput & { relations?: readonly string[] },
  options: GraphOptions,
  canReadAnchor = threadAccess(options.threads),
): Promise<LibraryGraphResult> {
  const { db: home } = options;
  const depth = input.depth ?? 1;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  if (!baselineLibraryAnchor(input.anchor)) return { nodes, edges, depth };
  const byId = new Map(mounts.map((mount) => [mount.manifest.id, mount]));
  const edgeKeys = new Set<string>();
  const byAnchor = new Map<string, GraphNode>();
  const redactions = new Map<string, GraphNode>();
  const relations = input.relations?.length ? new Set(input.relations) : undefined;
  let truncated = false;

  async function find(anchor: string, preferred?: string): Promise<Entry | undefined> {
    const target = preferred && byId.get(preferred);
    const candidates = preferred ? (target ? [target] : []) : mounts;
    for (const mount of candidates) {
      const row = indexedAnchor(mount, anchor, home);
      if (row && baselineLibraryAnchor(row.anchor) && await canReadAnchor(row.anchor, row.kind)) return { mount, row };
    }
  }
  const center = await find(input.anchor, input.collection);
  if (!center) return { nodes, edges, depth };
  const head = node(center);
  nodes.push(head);
  byAnchor.set(head.anchor, head);
  let frontier = [center];
  for (let level = 0; level < depth && frontier.length; level++) {
    const next: Entry[] = [];
    for (const entry of frontier) {
      const { mount, row } = entry;
      const from = byAnchor.get(row.anchor)!;
      let added = 0;
      for (const store of mounts) {
        if (added >= maxEdges || nodes.length >= maxNodes) break;
        // An unqualified edge in a different collection is ambiguous when the anchor is duplicated.
        const sameAnchorElsewhere = store !== mount && !!indexedAnchor(store, row.anchor, home);
        const related = withIndexedLibrary(store, (db) => readIndexedEdges(db, row.anchor), home) ?? [];
        for (const edge of related) {
          if (relations && !relations.has(edge.relation)) continue;
          const forward = edge.from_anchor.toLowerCase() === row.anchor.toLowerCase();
          const boundFrom = forward ? edge.from_collection_id : edge.to_collection_id;
          const boundTo = forward ? edge.to_collection_id : edge.from_collection_id;
          const anchor = forward ? edge.to_anchor : edge.from_anchor;
          if ((boundFrom && boundFrom !== from.collectionId) || (!boundFrom && sameAnchorElsewhere) ||
            !baselineLibraryAnchor(anchor)) continue;
          if (added >= maxEdges || nodes.length >= maxNodes) {
            truncated = true;
            break;
          }
          const restricted = edge.edge_sensitivity === 'private' || edge.edge_sensitivity === 'restricted';
          const target = restricted ? undefined : await find(anchor, boundTo ?? undefined);
          const key = [row.anchor, target?.row.anchor ?? anchor].sort().concat(edge.relation).join('\0');
          if (edgeKeys.has(key)) continue;
          edgeKeys.add(key);
          let to: GraphNode;
          if (target) {
            const previous = byAnchor.get(target.row.anchor);
            if (previous) to = previous;
            else {
              to = node(target);
              byAnchor.set(to.anchor, to);
              nodes.push(to);
              next.push(target);
            }
          } else {
            const key = anchor;
            const prior = redactions.get(key);
            if (prior) to = prior;
            else {
              const sensitivity = restricted ? edge.edge_sensitivity as 'private' | 'restricted' : 'restricted';
              to = {
                anchor: `[redacted:${redactions.size + 1}]`, collectionId: '', sensitivity, kind: 'unresolved',
                title: `[redacted — ${sensitivity} unresolved]`, redacted: true,
              };
              redactions.set(key, to);
              nodes.push(to);
            }
          }
          const edgeSensitivity = edge.edge_sensitivity === 'internal' || edge.edge_sensitivity === 'public'
            ? edge.edge_sensitivity : from.sensitivity === 'internal' || to.sensitivity === 'internal' ? 'internal' : 'public';
          edges.push({
            from: from.anchor, to: to.anchor, relation: edge.relation,
            crossCollection: from.collectionId !== to.collectionId,
            edgeSensitivity: to.redacted ? to.sensitivity : edgeSensitivity,
            provenance: to.redacted ? 'manual' : edge.provenance ?? 'manual', redacted: to.redacted,
            ...(to.redacted ? {} : { weight: libraryGraphEdgeWeight(edge) }),
          });
          added++;
        }
      }
      if (added >= maxEdges || nodes.length >= maxNodes) truncated = true;
    }
    frontier = next;
  }
  await options.assertCurrent();
  return { nodes, edges, center: head.anchor, depth, ...(truncated ? { truncated: true } : {}) };
}

function candidate(mount: IndexedMount, row: IndexedRow, query: string): Candidate {
  const text = query.toLowerCase();
  const keywords = parseKeywordList(row.keywords);
  const { sourcePath, readRef } = projectIndexedRow(mount, row);
  const includes = (value: string | null) => !!value?.toLowerCase().includes(text);
  const anchorMatch = includes(row.anchor) || text.match(/[a-z0-9]+/g)?.some((word) => word === row.anchor.toLowerCase());
  const keyword = keywords.find(includes);
  const [matchReason, snippet] = anchorMatch ? ['anchor', row.anchor] as const : includes(row.title) ? ['title', row.title] as const
    : includes(sourcePath ?? null) ? ['source', sourcePath] as const : includes(row.summary) ? ['summary', row.summary] as const
    : keyword ? ['keyword', keyword] as const : ['content', row.summary ?? row.title] as const;
  const cleaned = snippet?.replace(/\s+/g, ' ').trim();
  return {
    anchor: row.anchor, title: row.title, kind: row.kind, collectionId: mount.manifest.id, matchReason,
    textMatchScore: matchReason === 'anchor' ? 10 : matchReason === 'title' ? 6 : matchReason === 'content' ? 1 : 3,
    ...(cleaned ? { snippet: cleaned.length > 160 ? cleaned.slice(0, 157) + '...' : cleaned } : {}),
    ...(sourcePath ? { source: sourcePath } : {}), ...(readRef ? { readRef } : {}),
  };
}

export async function resolveLibraryGraph(
  mounts: readonly IndexedMount[],
  input: ResolveInput,
  options: GraphOptions,
): Promise<LibraryGraphResolution> {
  const query = input.query.trim();
  const noMatch = { status: 'no_match', queryKind: 'search', query,
    message: 'No knowledge nodes matched this query. Try an anchor, feature id, title keyword, or document path.',
    examples: ['F186', 'f186', 'harness', 'doc:plans/example.md'],
  } as const;
  if (!query || !baselineLibraryAnchor(query)) return { ...noMatch, examples: [...noMatch.examples] };
  const visible = new Set(mounts.map(({ manifest }) => manifest.id));
  const canReadAnchor = threadAccess(options.threads);
  async function score(result: Candidate, edges: IndexedGraphEdge[]): Promise<Candidate> {
    let edgeCount = 0;
    let weightedEdgeScore = 0;
    for (const edge of edges) {
      if (edge.edge_sensitivity === 'private' || edge.edge_sensitivity === 'restricted' ||
        (edge.from_collection_id && !visible.has(edge.from_collection_id)) ||
        (edge.to_collection_id && !visible.has(edge.to_collection_id)) ||
        !baselineLibraryAnchor(edge.from_anchor) || !baselineLibraryAnchor(edge.to_anchor) ||
        !await canReadAnchor(edge.from_anchor) || !await canReadAnchor(edge.to_anchor)) continue;
      edgeCount++;
      weightedEdgeScore += libraryGraphEdgeWeight(edge);
    }
    return { ...result, edgeCount, ...(edgeCount ? { weightedEdgeScore } : {}) };
  }
  const centers: Entry[] = [];
  for (const mount of mounts) {
    const row = indexedAnchor(mount, query, options.db);
    if (row && baselineLibraryAnchor(row.anchor) && await canReadAnchor(row.anchor, row.kind)) centers.push({ mount, row });
  }
  if (centers.length === 1) {
    const { mount, row } = centers[0];
    const center = candidate(mount, row, query);
    const graph = await buildLibraryGraph(mounts, { anchor: center.anchor, collection: center.collectionId,
      depth: input.depth, relations: input.relations }, options, canReadAnchor);
    return { status: 'graph', queryKind: 'exact', query, resolvedAnchor: center.anchor, resolvedCollectionId: center.collectionId,
      ...(center.source ? { resolvedSource: center.source } : {}), graph,
      ...(graph.nodes.length === 1 && !graph.edges.length ? { note: 'no_edges' } : {}) };
  }
  if (centers.length > 1) {
    const candidates = [];
    for (const { mount, row } of centers.slice(0, candidateLimit)) {
      const item = candidate(mount, row, query);
      const edges = withIndexedLibrary(mount, (db) => readIndexedEdges(db, row.anchor), options.db) ?? [];
      candidates.push(await score(item, edges));
    }
    return { status: 'candidates', queryKind: 'search', query, candidates };
  }

  const hits: Candidate[] = [];
  for (const mount of mounts) {
    const main = mount.manifest.id === homeCollection && options.db;
    if (!main && !mount.sqlitePath) continue;
    const db = main || openIndexedLibrary(mount.sqlitePath!);
    try {
      const embedding = !main && mount.manifest.status === 'stale' ? undefined : options.embedding;
      if (!main && embedding) loadMemoryVectorExtension(db);
      const search = new SearchOperations(db, embedding, options.assertCurrent);
      const found = await search.query({ query, options: { scope: 'all', mode: 'hybrid', limit: candidateLimit * 2 } });
      const lookup = selectIndexedEvidence(db, mount);
      for (const hit of found.hits) {
        const row = baselineLibraryAnchor(hit.anchor) && lookup.get(hit.anchor, mount.manifest.id);
        if (!row || !await canReadAnchor(row.anchor, row.kind)) continue;
        const projected = candidate(mount, row, query);
        if (!hasIndexedMatchEvidence({ ...hit, sourcePath: projected.source, summary: row.summary ?? undefined,
          keywords: parseKeywordList(row.keywords) }, query))
          continue;
        hits.push(await score(projected, readIndexedEdges(db, projected.anchor)));
      }
    } finally {
      if (!main) db.close();
    }
  }
  await options.assertCurrent();
  const primary = mounts.find(({ manifest }) => manifest.kind === 'project')?.manifest.id ?? mounts[0]?.manifest.id;
  const penalty = (hit: Candidate) => hit.collectionId === primary ? 0 : 2;
  hits.sort((a, b) => (b.textMatchScore ?? 0) - (a.textMatchScore ?? 0) ||
    ((b.weightedEdgeScore ?? 0) - penalty(b)) - ((a.weightedEdgeScore ?? 0) - penalty(a)) || penalty(a) - penalty(b));
  return hits.length ? { status: 'candidates', queryKind: 'search', query, candidates: hits.slice(0, candidateLimit) }
    : { ...noMatch, examples: [...noMatch.examples] };
}
