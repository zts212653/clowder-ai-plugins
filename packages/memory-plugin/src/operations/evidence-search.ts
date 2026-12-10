import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  evidenceCoverageDispatchSchema,
  type EvidenceSearchDispatch,
  type EvidenceSearchItem,
  type EvidenceSearchResult,
  evidenceSearchDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import { entityProvenanceSchema } from '@clowder-ai/plugin-memory-contract/entity';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import { applySalienceRerank, computeVariantId, type F163Authority, freezeFlags } from '../governance/f163-types.js';
import type { MemoryEmbeddingPort } from '../host-port.js';
import { rankCallbackConsumption } from './callback-evidence-ranking.js';
import { checkDiscoveryLifetime, discoverKnowledge, type KnowledgeDiscoverySource } from '../knowledge-discovery.js';
import {
  baselineLibraryAnchor,
  homeCollection,
  indexedCollectionPredicate,
  type IndexedMount,
  type IndexedRow,
  indexedThreadId,
  openIndexedLibrary,
  projectIndexedRow,
  publicIndexedMount,
  selectIndexedEvidence,
} from '../library/indexed-library-read.js';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import { loadMemoryVectorExtension } from '../open-memory-storage.js';
import { readEvidenceConventionGraph } from './evidence-convention-graph.js';
import { searchEvidenceCoverage } from './evidence-coverage.js';
import { expandEvidence } from './evidence-expansion.js';
import { parseKeywordList } from './fts.js';
import type { EntitySearchBinding } from './evidence-search-ranking.js';
import { type OwnedSearchHit, SearchOperations } from './search.js';

const globalCollection = 'global:methods';
const projectionCap = 100;
const isInternal = (manifest: IndexedMount['manifest']) =>
  manifest.sensitivity === 'public' || manifest.sensitivity === 'internal';
const existingSource = (a: IndexedMount, b: IndexedMount) =>
  a.manifest.id === b.manifest.id &&
  a.sqlitePath === b.sqlitePath &&
  a.manifest.root === b.manifest.root &&
  a.manifest.sensitivity === b.manifest.sensitivity &&
  a.manifest.status === b.manifest.status &&
  a.manifest.updatedAt === b.manifest.updatedAt;

function isInside(root: string, path: string) {
  const local = relative(root, path);
  return local !== '' && !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep);
}

type Options = EvidenceSearchDispatch['input']['options'];
type Group = NonNullable<EvidenceSearchResult['collectionGroups']>[number];
type Meta = EvidenceSearchResult['meta'];
type Candidate = {
  row: IndexedRow;
  hit: OwnedSearchHit;
  sourceIds?: string[];
  alwaysOn?: boolean;
};
type Projected = {
  item: EvidenceSearchItem;
  entities?: EntitySearchBinding[];
  mount: IndexedMount;
  threadId?: string;
  sourceIds?: string[];
  alwaysOn?: boolean;
};
const priorities: Record<string, number> = {
  document_index_initializing: 5,
  evidence_store_error: 4,
  passage_vector_search_error: 3,
  passage_vector_budget_exhausted: 3,
  passage_vector_admission_budget_insufficient: 3,
  passage_embedding_unavailable: 2,
  raw_lexical_only: 1,
};

function selectMounts(mounts: readonly IndexedMount[], options: Options) {
  const { dimension = 'all', scope, collections } = options;
  if (dimension === 'library') return mounts.filter(({ manifest }) => isInternal(manifest));
  if (dimension === 'collection') {
    const byId = new Map(mounts.map((mount) => [mount.manifest.id, mount]));
    return [...new Set(collections)].flatMap((id) => byId.get(id) ?? []);
  }
  const ids =
    dimension === 'project'
      ? [homeCollection]
      : dimension === 'global'
        ? [globalCollection]
        : scope === 'threads' || scope === 'sessions'
          ? [homeCollection]
          : [homeCollection, globalCollection];
  return ids.flatMap((id) => mounts.find(({ manifest }) => manifest.id === id && isInternal(manifest)) ?? []);
}

function hydrate(
  mount: IndexedMount,
  { hit, row }: Candidate,
  query: string,
  explain: boolean,
  threadId?: string,
): EvidenceSearchItem {
  const { anchor, kind, title, snippet, sourceHash, authority } = hit;
  const stored = projectIndexedRow(mount, row, snippet);
  const status = hit.status ?? 'active';
  const updatedAt = hit.updatedAt ?? '';
  if (!isInternal(mount.manifest))
    return {
      anchor,
      kind,
      status,
      updatedAt,
      title: `[redacted — ${mount.manifest.sensitivity} collection]`,
    };
  const keywords = parseKeywordList(row.keywords);
  const q = query.trim().toLowerCase();
  const contains = (value: string) => value.toLowerCase().includes(q);
  const matchReason =
    hit.matchReason ??
    (contains(anchor)
      ? 'anchor'
      : contains(title)
        ? 'title'
        : contains(snippet)
          ? 'summary'
          : keywords.some(contains)
            ? 'keyword'
            : 'content');
  const readRef =
    stored.readRef?.kind === 'file' ||
    (stored.readRef?.kind === 'message' && threadId && stored.readRef.threadId === threadId)
      ? stored.readRef
      : undefined;
  const drill = stored.drillDown;
  const drillDown =
    readRef?.kind === 'message' &&
    (drill?.tool === 'cat_cafe_get_message' || drill?.tool === 'cat_cafe_get_thread_context')
      ? {
          ...drill,
          params: Object.fromEntries(
            Object.entries(drill.params).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value]] : [])),
          ),
        }
      : undefined;
  return {
    anchor,
    kind,
    title,
    status,
    updatedAt,
    summary: snippet,
    ...(keywords.length ? { keywords } : {}),
    ...(sourceHash ? { sourceHash } : {}),
    ...(authority ? { authority } : {}),
    ...(stored.sourcePath ? { sourcePath: stored.sourcePath } : {}),
    ...(readRef ? { readRef } : {}),
    ...(drillDown ? { drillDown } : {}),
    ...(hit.retrievalScore === undefined ? {} : { retrievalScore: hit.retrievalScore }),
    ...(hit.passages
      ? {
          passages: hit.passages.map(({ context, ...passage }) => ({
            ...passage,
            ...(context ? { context: [...context] } : {}),
          })),
        }
      : {}),
    matchReason,
    ...(explain ? { rankingFactors: hit.rankingFactors ?? { bm25Score: hit.rank } } : {}),
  };
}

/** Search and default expansion share the same private mounts and result admission. */
export function createOwnedEvidenceSearch(options: {
  catalog: Pick<OwnedLibraryCatalog, 'visible' | 'documentScope' | 'ownerUserId'>;
  db: Database.Database;
  embedding?: MemoryEmbeddingPort;
  threads?: Pick<PluginThreadHost, 'list'>;
  projectRoot?: string;
  shadowStore?: ReturnType<typeof import('./recall-shadow-store.js').createRecallShadowStore>;
}) {
  const { catalog, db, embedding, threads } = options;
  const childRoots = () =>
    catalog
      .documentScope(catalog.ownerUserId, false, homeCollection)
      ?.roots.filter(({ id }) => id !== homeCollection)
      .map(({ root }) => root) ?? [];
  const allowedPath = (mount: IndexedMount, path: string | null | undefined, roots: string[]) => {
    if (mount.manifest.id !== homeCollection || !path) return true;
    const absolute = resolve(mount.manifest.root, path);
    return !roots.some((root) => isInside(mount.manifest.root, root) && isInside(root, absolute));
  };
  async function resolveBase(
    query: string,
    request: Options,
    actor: PluginActionContext,
    deadlineAt: number,
    retrieval: {
      withSeeds?: boolean;
      withSalience?: boolean;
      authorityBoost?: boolean;
      includeBackstop?: boolean;
      work?: { signal: AbortSignal; deadlineAt: number };
    } = {},
  ) {
    const { withSeeds, withSalience, authorityBoost = false, includeBackstop, work } = retrieval;
    const lifetime = work ?? { signal: actor.signal, deadlineAt };
    const assertPublication = async () => {
      await actor.assertCurrent();
      checkDiscoveryLifetime({
        signal: actor.signal,
        deadlineAt: work ? undefined : deadlineAt,
      });
    };
    const assertCurrent = async () => {
      await assertPublication();
      if (work) checkDiscoveryLifetime(work);
    };
    await assertCurrent();
    const owner = catalog.ownerUserId;
    const ownerAuthorized = owner === actor.userId && actor.ownerAuthProvenance === 'strict';
    const entityRegistry = ownerAuthorized ? new EntityRegistryStore(db) : undefined;
    const groupResults = request.dimension === 'library' || request.dimension === 'collection';
    const visible = () =>
      selectMounts(
        catalog
          .visible(actor.userId, ownerAuthorized && request.dimension === 'collection')
          .filter(
            (mount): mount is IndexedMount =>
              publicIndexedMount(mount) ||
              (ownerAuthorized &&
                request.dimension === 'collection' &&
                typeof mount.manifest.root === 'string' &&
                mount.manifest.status !== 'archived' &&
                mount.manifest.status !== 'blocked'),
          ),
        request,
      );
    const admitted = visible();
    const coveredRoots = childRoots();
    function checkThread(threadId: string) {
      if (!threads || !ownerAuthorized || threadId.length > 500) return Promise.resolve(false);
      return threads
        .list({ threadIds: [threadId] })
        .then((rows) => rows.some(({ id, createdBy }) => id === threadId && createdBy === actor?.userId));
    }
    const threadAdmissions = new Map<string, Promise<boolean>>();
    const limit = request.limit ?? 10;
    const groups: Group[] = [];
    const metas: Meta[] = [];
    const adapters = admitted.flatMap((mount): KnowledgeDiscoverySource<Candidate, Projected>[] => {
      const { id, sensitivity } = mount.manifest;
      const home = id === homeCollection;
      const hasIndex = home || Boolean(mount.sqlitePath);
      const group: Group | undefined = groupResults
        ? {
            collectionId: id,
            sensitivity,
            status: hasIndex ? 'ok' : 'skipped',
            durationMs: 0,
            items: [],
          }
        : undefined;
      if (group) groups.push(group);
      if (!hasIndex) return [];
      return [
        {
          id,
          tolerateError: groupResults || !home,
          async read(page) {
            const offset = Number(page.cursor ?? 0);
            const end = Math.min(projectionCap, offset + page.limit);
            const started = Date.now();
            const index = home ? db : openIndexedLibrary(mount.sqlitePath!);
            try {
              const sourceEmbedding = !home && mount.manifest.status === 'stale' ? undefined : embedding;
              if (!home && sourceEmbedding) loadMemoryVectorExtension(index);
              const search = new SearchOperations(index, sourceEmbedding, async () => {
                checkDiscoveryLifetime(page);
                await assertCurrent();
              });
              const result = await search.query(
                {
                  query: page.query,
                  options: {
                    ...request,
                    includePullOnly: true,
                    limit: end,
                    threadId: request.threadId || undefined,
                  },
                },
                undefined,
                {
                  authorityBoost,
                  includeBackstop,
                  entity:
                    home && entityRegistry && isInternal(mount.manifest)
                      ? {
                          registry: entityRegistry,
                          userId: actor.userId,
                          admit: (row) =>
                            (!groupResults || baselineLibraryAnchor(row.anchor)) &&
                            allowedPath(mount, row.source_path, coveredRoots),
                        }
                      : undefined,
                },
              );
              metas.push(result);
              const lookup = selectIndexedEvidence(index, mount);
              const sourceIds =
                withSeeds &&
                isInternal(mount.manifest) &&
                index.prepare("SELECT 1 FROM pragma_table_info('evidence_docs') WHERE name='source_ids'").get()
                  ? index
                      .prepare<[string], string>(
                        'SELECT source_ids FROM evidence_docs WHERE anchor=? AND source_ids IS NOT NULL',
                      )
                      .pluck()
                  : undefined;
              const activation =
                withSalience && isInternal(mount.manifest)
                  ? index.prepare<[string], string>('SELECT activation FROM evidence_docs WHERE anchor=?').pluck()
                  : undefined;
              return {
                candidates: result.hits.slice(offset, end).flatMap((hit) => {
                  const row = lookup.get(hit.anchor, id);
                  return row
                    ? [
                        {
                          hit,
                          row,
                          sourceIds: sourceIds ? parseKeywordList(sourceIds.get(row.anchor) ?? null) : undefined,
                          alwaysOn: activation?.get(row.anchor) === 'always_on',
                        },
                      ]
                    : [];
                }),
                ...(result.hits.length < end
                  ? {}
                  : end < projectionCap
                    ? { nextCursor: String(end) }
                    : { truncated: true }),
              };
            } finally {
              if (group) group.durationMs += Date.now() - started;
              if (!home) index.close();
            }
          },
          eligible: ({ row }) =>
            ((home && !groupResults) || baselineLibraryAnchor(row.anchor)) &&
            (!request.threadId || row.anchor === 'thread-' + request.threadId) &&
            allowedPath(mount, row.source_path, coveredRoots),
          async project(candidate) {
            const { row } = candidate;
            const thread =
              indexedThreadId(row.anchor) ??
              (row.kind === 'session'
                ? row.source_path
                    ?.replaceAll('\\', '/')
                    .match(/^(?:transcripts\/)?threads\/([^/]+)\/[^/]+\/sessions\/[^/]+\//u)?.[1]
                : undefined);
            if (!thread && (row.kind === 'thread' || row.kind === 'session')) return null;
            if (thread) {
              let permit = threadAdmissions.get(thread);
              if (!permit) {
                permit = checkThread(thread);
                threadAdmissions.set(thread, permit);
              }
              if (!(await permit)) return null;
            }
            return {
              mount,
              item: hydrate(mount, candidate, query, request.explain === true, thread),
              threadId: thread,
              entities: candidate.hit.entities,
              sourceIds: candidate.sourceIds,
              alwaysOn: candidate.alwaysOn,
            };
          },
          key: ({ item }) => item.anchor,
          candidateKey: ({ row }) => row.anchor,
        },
      ];
    });
    const found = await discoverKnowledge(query, {
      sources: adapters,
      limit,
      candidateBudget: projectionCap,
      ...lifetime,
    });
    const published = new WeakMap<EvidenceSearchItem, Projected>();
    function retained(item: Projected, current: IndexedMount[], roots: string[]) {
      return (
        current.some((mount) => existingSource(item.mount, mount)) &&
        allowedPath(item.mount, item.item.sourcePath, roots)
      );
    }
    function verifiedEntities(item: Projected) {
      return item.entities?.filter(({ match, sourceRevision }) =>
        entityRegistry?.isCurrentVisibleRevision(match.entityId, sourceRevision, actor.userId),
      );
    }
    async function retain(item: EvidenceSearchItem) {
      const candidate = published.get(item);
      if (!candidate || (candidate.threadId && !(await checkThread(candidate.threadId)))) return false;
      await assertPublication();
      return (
        retained(candidate, visible(), childRoots()) &&
        (!candidate.entities || Boolean(verifiedEntities(candidate)?.length))
      );
    }
    async function publish() {
      const liveThreads = new Set(
        await Promise.all([...threadAdmissions.keys()].map(async (id) => ((await checkThread(id)) ? id : undefined))),
      );
      await assertPublication();
      const roots = childRoots();
      const current = visible();
      const projected = new Map<Projected, Projected | null>();
      function project(candidate: Projected) {
        if (projected.has(candidate)) return projected.get(candidate) ?? [];
        if (!retained(candidate, current, roots) || (candidate.threadId && !liveThreads.has(candidate.threadId))) {
          projected.set(candidate, null);
          return [];
        }
        const bindings = verifiedEntities(candidate);
        if (candidate.entities && !bindings?.length) {
          projected.set(candidate, null);
          return [];
        }
        const item = candidate.item;
        const entityMatches = bindings?.map(({ match }) => ({
          ...match,
          provenance: match.provenance.flatMap((pointer) => {
            const parsed = entityProvenanceSchema.safeParse(pointer);
            if (!parsed.success) return [];
            const { source, threadId, messageId, messageIds, anchor, sourcePath, note, date } = parsed.data;
            if (threadId && threadId === candidate.threadId)
              return [{ source, threadId, messageId, messageIds, note, date }];
            const sameFile =
              !sourcePath ||
              sourcePath.replaceAll('\\', '/') === item.sourcePath ||
              (item.readRef?.kind === 'file' && sourcePath.replaceAll('\\', '/') === item.readRef.path);
            if (anchor === item.anchor && sameFile) return [{ source, anchor, sourcePath, note, date }];
            return [{ source }];
          }),
        }));
        const output = entityMatches?.length
          ? { ...candidate, item: { ...item, entityMatches, matchReason: 'entity:' + entityMatches[0]!.entityId } }
          : candidate;
        published.set(output.item, candidate);
        projected.set(candidate, output);
        return output;
      }
      const collectionGroups = groups
        .filter(({ collectionId }) =>
          admitted.some(
            (mount) => mount.manifest.id === collectionId && current.some((next) => existingSource(mount, next)),
          ),
        )
        .map((group) => ({ ...group }));
      const sources = new Set<EvidenceSearchResult['sources'][number]>();
      let sourceFailed = false;
      for (const source of found.sources) {
        if (
          !admitted.some(
            (mount) => mount.manifest.id === source.sourceId && current.some((next) => existingSource(mount, next)),
          )
        )
          continue;
        const items = source.items.flatMap(project).map(({ item }) => item);
        const group = collectionGroups.find(({ collectionId }) => collectionId === source.sourceId);
        if (group) {
          group.status = source.stopReason === 'error' ? 'error' : 'ok';
          group.items = items;
        }
        if (source.stopReason === 'error') sourceFailed = true;
        const kind = source.sourceId.startsWith('project:')
          ? 'project'
          : source.sourceId.startsWith('global:')
            ? 'global'
            : undefined;
        if (kind && (items.length || (!groupResults && kind === 'project'))) sources.add(kind);
      }
      const meta = sourceFailed
        ? {
            degraded: true,
            degradeReason: 'evidence_store_error',
            effectiveMode: undefined,
          }
        : metas
            .filter(({ degraded }) => degraded)
            .sort((a, b) => (priorities[b.degradeReason ?? ''] ?? 0) - (priorities[a.degradeReason ?? ''] ?? 0))[0];
      const seeds = found.items.flatMap(project);
      const result: EvidenceSearchResult = {
        query,
        results: seeds.map(({ item }) => item),
        sources: [...sources],
        resolverVersion: found.version,
        meta: meta
          ? {
              degraded: true,
              degradeReason: meta.degradeReason,
              effectiveMode: meta.effectiveMode,
            }
          : { degraded: false },
        ...(groupResults ? { collectionGroups } : {}),
        ...(!request.dimension || request.dimension === 'all'
          ? {
              deprecationWarnings: [
                'dimension: "all" is deprecated. Use dimension: "library" for multi-collection search.',
              ],
            }
          : {}),
      };
      return { result, seeds };
    }
    return { publish, retain };
  }

  async function searchAuthorized(value: unknown, actor: PluginActionContext, recordComparison = false): Promise<EvidenceSearchResult> {
    const {
      input: { query, options: request },
    } = evidenceSearchDispatchSchema.parse(value);
    const lifetime = { signal: actor.signal, deadlineAt: Date.now() + 15_000 };
    const flags = freezeFlags();
    const expanding = request.includeExpansion !== false && !request.threadId;
    const base = await resolveBase(query, request, actor, lifetime.deadlineAt, {
      withSeeds: expanding,
      withSalience: flags.retrievalRerank !== 'off',
      authorityBoost: flags.authorityBoost === 'on',
      includeBackstop: flags.compression === 'off',
    });
    const initial = await base.publish();
    const projectDepth =
      (!request.dimension || request.dimension === 'all' || request.dimension === 'project') &&
      (!request.scope || request.scope === 'all' || request.scope === 'docs');
    const projectRoot = options.projectRoot;
    const expansion = await expandEvidence({
      query,
      seeds: initial.seeds,
      lifetime,
      disabled: request.includeExpansion === false,
      exactThread: Boolean(request.threadId),
      ...(projectRoot && projectDepth ? { graph: () => readEvidenceConventionGraph(projectRoot) } : {}),
      retainSeed: base.retain,
      async probe(term, scope, threadId) {
        if (request.scope && request.scope !== 'all' && request.scope !== scope)
          return { results: [], retain: async () => false };
        const related = await resolveBase(
          term,
          { ...request, scope, threadId, limit: 3, mode: 'lexical' },
          actor,
          lifetime.deadlineAt,
          { authorityBoost: flags.authorityBoost === 'on', includeBackstop: flags.compression === 'off' },
        );
        return {
          results: (await related.publish()).result.results,
          retain: related.retain,
        };
      },
    });
    const { result, seeds } = expansion.expansionMeta.attempted ? await base.publish() : initial;
    const taskContext = request.salience ?? {
      activeFeatureIds: [],
      truthSourceRef: null,
      recentArtifactRefs: [],
    };
    const reranked =
      flags.retrievalRerank !== 'off'
        ? applySalienceRerank(
            seeds.map(({ item, alwaysOn }) => ({
              item,
              anchor: item.anchor,
              keywords: item.keywords,
              authority: item.authority as F163Authority | undefined,
              activation: alwaysOn ? ('always_on' as const) : undefined,
            })),
            taskContext,
          )
        : undefined;
    const boostSource: NonNullable<EvidenceSearchResult['governance']>['boostSource'] = [
      flags.authorityBoost === 'off' ? 'legacy' : 'authority_boost',
    ];
    const applied = reranked && flags.retrievalRerank === 'on';
    if (applied) boostSource.push('retrieval_rerank');
    let injectionSources: string[] | undefined;
    if (flags.alwaysOnInjection !== 'off') {
      const home = catalog
        .visible(actor.userId, false)
        .filter(publicIndexedMount)
        .find(({ manifest }) => manifest.id === homeCollection);
      injectionSources = [];
      if (home) {
        const roots = childRoots();
        injectionSources = db
          .prepare<[string], { anchor: string; source_path: string | null }>(
            "SELECT anchor, source_path FROM evidence_docs WHERE activation='always_on' AND authority='constitutional' AND status='active' " +
              "AND kind NOT IN ('thread', 'session') AND " +
              indexedCollectionPredicate(home),
          )
          .all(homeCollection)
          .filter((item) => allowedPath(home, item.source_path, roots))
          .map(({ anchor }) => anchor);
      }
    }
    let results = applied ? reranked.items.map(({ item }) => item) : result.results;
    if (recordComparison && actor.catId !== 'user' && options.shadowStore) {
      const key = query.trim().toLowerCase();
      const protectedAnchors = new Set(results.filter(({ anchor, title }) =>
        anchor.toLowerCase() === key || title.toLowerCase() === key).map(({ anchor }) => anchor));
      const { live, shadow } = rankCallbackConsumption(
        db, results.map((item) => ({ ...item, updated_at: item.updatedAt, item })), protectedAnchors,
      );
      results = live.map(({ item }) => item);
      if (shadow) options.shadowStore.record({
        ownerUserId: actor.userId, threadId: actor.threadId, invocationId: actor.invocationId, catId: actor.catId,
      }, results.map(({ anchor }) => anchor), shadow);
    }
    return {
      ...result,
      ...expansion,
      results,
      governance: {
        flags,
        variantId: computeVariantId(flags),
        boostSource,
        ...(injectionSources ? { injectionSources } : {}),
        ...(reranked
          ? {
              rerank: {
                taskContext,
                before: result.results.map(({ anchor }) => anchor),
                after: reranked.items.map(({ item }) => item.anchor),
                scores: reranked.scores,
              },
            }
          : {}),
      },
    };
  }

  function coverage(value: unknown, actor?: PluginActionContext) {
    const {
      input: { query, options: request },
    } = evidenceCoverageDispatchSchema.parse(value);
    if (!actor) throw new Error('memory_evidence_search_access_denied');
    const deadlineAt = Date.now() + 15_000;
    const flags = freezeFlags();
    return searchEvidenceCoverage(
      query,
      request,
      async (term, scope, mode, limit, workDeadline, signal, threadId) => {
        const base = await resolveBase(
          term,
          { dimension: 'project', scope, mode, limit, threadId },
          actor,
          deadlineAt,
          {
            withSeeds: true,
            authorityBoost: flags.authorityBoost === 'on',
            includeBackstop: flags.compression === 'off',
            work: { signal, deadlineAt: workDeadline },
          },
        );
        const { result, seeds } = await base.publish();
        return { seeds, meta: result.meta, retain: base.retain };
      },
      {
        projectRoot: options.projectRoot,
        signal: actor.signal,
        assertCurrent: () => actor.assertCurrent(),
      },
    );
  }

  async function search(value: unknown, actor?: PluginActionContext): Promise<EvidenceSearchResult> {
    if (!actor) throw new Error('memory_evidence_search_access_denied');
    return searchAuthorized(value, actor, true);
  }

  async function continuityReferences(query: string, actor: PluginActionContext, limit = 5) {
    if (actor.userId !== catalog.ownerUserId || actor.ownerAuthProvenance !== 'strict') return [];
    const { results } = await searchAuthorized({
      operation: 'search.evidence', input: { query, options: { limit, scope: 'docs', mode: 'hybrid' } },
    }, actor);
    return results.map(({ anchor, sourcePath, kind }, rank) => ({ anchor, rank, sourcePath, docKind: kind }));
  }

  return Object.assign(search, { coverage, continuityReferences });
}
