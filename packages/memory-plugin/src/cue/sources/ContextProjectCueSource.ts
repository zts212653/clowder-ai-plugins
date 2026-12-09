import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { SearchHitDto } from '@clowder-ai/plugin-memory-contract';
import type { MemoryCueDocumentWindowRequest } from '@clowder-ai/plugin-memory-contract/cue';
import type { RecallScopeV1 } from '@clowder-ai/plugin-memory-contract/matter';
import { vectorGenerationTables, type VectorGenerationId } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import Database from 'better-sqlite3';
import { z } from 'zod';
import type { MemoryHostPorts } from '../../host-port.js';
import type { OwnedLibraryCatalog } from '../../library/owned-library-catalog.js';
import { lessonSections } from '../../indexer/lesson-sections.js';
import type { PublishedDocumentSource } from '../../indexer/PublishedDocumentSource.js';
import type { KnowledgeDiscoverySource } from '../../knowledge-discovery.js';
import { hasIndexedMatchEvidence } from '../../knowledge-match-evidence.js';
import { loadMemoryVectorExtension, memorySqliteBinding } from '../../open-memory-storage.js';
import { nearestDocuments } from '../../operations/vectors.js';
import { SearchOperations } from '../../operations/search.js';
import type { MemoryCueSourceProjection } from '../MemoryCueResolverRegistry.js';
import { canonicalProjectDocumentWindow, readCanonicalProjectDocument } from './canonical-project-document.js';

const prefix = 'project-collection:';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const inactive = new Set(['invalidated', 'superseded', 'retired', 'archived', 'historical', 'stale']);
const manifestSchema = z.object({
  id: z.string(),
  kind: z.string(),
  root: z.string(),
  ownerUserId: z.string().nullish(),
  status: z.string().default('active'),
  sensitivity: z.enum(['private', 'restricted', 'public', 'internal']),
  updatedAt: z.string(),
});
const coordinateSchema = z.object({ collectionId: z.string(), anchor: z.string(), binding: z.string(),
  generation: z.enum(['g0', 'g1']).optional(), }).strict();
type Coordinate = z.infer<typeof coordinateSchema>;

function parseCoordinate(text: string): Coordinate | null {
  if (!text.startsWith(prefix)) return null;
  try {
    return coordinateSchema.parse(JSON.parse(Buffer.from(text.slice(prefix.length), 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}

interface BoundProject {
  id: string;
  root: string;
  dbPath?: string;
  binding: string;
  privateSource: boolean;
}

/** Bind to the exact live project and original published document, including external collections. */
export class ContextProjectCueSource {
  constructor(private readonly config: {
    db: Database.Database;
    dataDir: string;
    homeProjectPath: string;
    homeDocsRoot: string;
    currentProjectPath(scope: RecallScopeV1): Promise<string | undefined>;
    catalog?: Pick<OwnedLibraryCatalog, 'visible'>;
    assertCurrent(): Promise<void>;
    embedding?: MemoryHostPorts['memoryEmbedding'];
    readGeneration?(collectionId: string): Promise<VectorGenerationId | null>;
    published?: Pick<PublishedDocumentSource, 'snapshot'>;
  }) {}

  private async bind(scope: RecallScopeV1): Promise<BoundProject | null> {
    const path = await this.config.currentProjectPath(scope);
    if (!path) return null;
    const [project, home] = await Promise.all([
      realpath(path).catch(() => null),
      realpath(this.config.homeProjectPath).catch(() => null),
    ]);
    if (!project || !home) return null;
    const homeBound = project === home;
    let name = basename(path).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!/^[a-z]/.test(name)) name = `p${name}`;
    const id = homeBound ? 'project:cat-cafe' : `project:${name}-${sha(resolve(path)).slice(0, 8)}`;
    const { catalog } = this.config;
    const mount = catalog?.visible(scope.ownerUserId, true, id)[0];
    const candidates: unknown[] = catalog ? (mount ? [mount.manifest] : [])
      : JSON.parse(await readFile(join(this.config.dataDir, 'library', 'collections.json'), 'utf8').catch(() => '[]'));
    const manifests = z.array(z.unknown()).parse(candidates).flatMap((value) => {
      const entry = manifestSchema.safeParse(value);
      return entry.success && entry.data.id === id ? [entry.data] : [];
    });
    const [manifest] = manifests.length === 1 ? manifests : [];
    const external = catalog ? mount?.sqlitePath : join(this.config.dataDir, 'library', id.replace(':', '-'), 'evidence.sqlite');
    if (!homeBound && !external) return null;
    if (!manifest || manifest.kind !== 'project' || manifest.status !== 'active') return null;
    const root = await realpath(manifest.root).catch(() => null);
    const expectedRoot = homeBound ? await realpath(this.config.homeDocsRoot).catch(() => null) : project;
    if (!root || root !== expectedRoot) return null;
    const privateSource = manifest.sensitivity === 'private' || manifest.sensitivity === 'restricted';
    if (privateSource && manifest.ownerUserId !== scope.ownerUserId) return null;
    return {
      id, root,
      ...(homeBound ? {} : { dbPath: external }),
      binding: sha(JSON.stringify([id, project, root, manifest.ownerUserId ?? null,
        manifest.sensitivity, manifest.status, manifest.updatedAt])),
      privateSource,
    };
  }

  private async withDb<T>(bound: BoundProject, read: (db: Database.Database) => T | Promise<T>): Promise<T> {
    if (!bound.dbPath) return read(this.config.db);
    const db = new Database(bound.dbPath, { fileMustExist: true, readonly: true, nativeBinding: memorySqliteBinding() });
    try {
      if (this.config.embedding) loadMemoryVectorExtension(db);
      return await read(db);
    } finally {
      db.close();
    }
  }

  private async project(bound: BoundProject, anchor: string, generation?: VectorGenerationId) {
    const item = await this.withDb(bound, (db) => {
      const { documentSources, metadata } = vectorGenerationTables(generation);
      if (this.config.catalog && db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(metadata) &&
        db.prepare("SELECT 1 FROM " + metadata + " WHERE key='vector_invalidation_quarantined' AND value='1'").get())
        return undefined;
      if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(documentSources)) return undefined;
      return db.prepare<[string], {
        anchor: string; status: string; kind: string; superseded_by: string | null;
        source_path: string | null; source_hash: string; vector_hash: string | null;
      }>(`SELECT d.anchor, d.status, d.kind, d.superseded_by, d.source_path, d.source_hash, v.source_hash AS vector_hash
        FROM evidence_docs d LEFT JOIN ${documentSources} v ON v.anchor=d.anchor WHERE d.anchor=? COLLATE NOCASE`).get(anchor);
    });
    if (!item || inactive.has(item.status) || item.superseded_by || !item.source_path ||
      !/^[0-9a-f]{16,64}$/.test(item.source_hash) || !item.vector_hash) return { failure: 'source_forgotten' } as const;
    if (item.source_hash !== item.vector_hash) return { failure: 'source_corrected' } as const;
    const published = !bound.dbPath ? await this.config.published?.snapshot() : undefined;
    const document = await readCanonicalProjectDocument(bound.root, item.source_path, published);
    if (!document) return { failure: 'source_forgotten' } as const;
    const split = item.kind === 'lesson' && item.source_path === 'lessons-learned.md' && /^LL-\d+$/.test(item.anchor);
    const lesson = split ? lessonSections(document.content).find((item) => item.anchor === anchor) : undefined;
    if (split && !lesson) return { failure: 'source_forgotten' } as const;
    if (!sha(lesson?.content ?? document.content).startsWith(item.source_hash)) return { failure: 'source_corrected' } as const;
    const coordinate = prefix + Buffer.from(JSON.stringify({
      collectionId: bound.id, anchor: item.anchor, binding: bound.binding,
      ...(this.config.catalog && generation ? { generation } : {}),
    })).toString('base64url');
    if (coordinate.length > 500) return { failure: 'source_forgotten' } as const;
    const source: MemoryCueSourceProjection = {
      anchor: coordinate, revision: document.revision,
      title: 'Current project source', summary: 'A current project source can be read.',
      visibility: bound.privateSource ? 'owner_private' : 'owner_public', drillFamily: 'evidence',
    };
    return { document, source, defaultOffset: lesson?.start };
  }

  async discoverySource(input: { scope: RecallScopeV1; query: string; signal?: AbortSignal }): Promise<KnowledgeDiscoverySource<
    SearchHitDto, MemoryCueSourceProjection
  > | null> {
    const bound = await this.bind(input.scope);
    if (!bound) return null;
    let generation: VectorGenerationId | undefined;
    let semanticAnchors = new Set<string>();
    let activeSignal = input.signal;
    const embedding = this.config.embedding;
    const project = async (anchor: string) => {
      activeSignal?.throwIfAborted();
      const current = await this.bind(input.scope);
      if (current?.binding !== bound.binding) return null;
      const result = await this.project(bound, anchor, generation);
      activeSignal?.throwIfAborted();
      return result.source ?? null;
    };
    return {
      id: `project:${bound.id}`,
      async revalidate(item) {
        const coordinate = parseCoordinate(item.anchor);
        const current = coordinate && await project(coordinate.anchor);
        return current && current.revision === item.revision ? current : null;
      },
      candidateKey: (item) => item.anchor,
      key: (item) => item.anchor,
      eligible: (item) => semanticAnchors.has(item.anchor) || hasIndexedMatchEvidence({ ...item, summary: item.snippet }, input.query),
      project: (item) => project(item.anchor),
      read: ({ cursor, limit, signal }) => this.withDb(bound, async (db) => {
        activeSignal = signal ?? input.signal;
        const offset = cursor ? Number(cursor) : 0;
        const end = Math.min(20, offset + limit);
        const store = new SearchOperations(db, embedding && { embedQuery: async (text) => {
          const vector = await embedding.embedQuery(text);
          generation = vector?.model.generationId === 'g1' ? 'g1' : 'g0';
          if (vector) {
            try { semanticAnchors = new Set(nearestDocuments(db, vector, 100).map(({ anchor }) => anchor)); }
            catch { semanticAnchors.clear(); }
          }
          return vector;
        } }, this.config.assertCurrent);
        const result = await store.query({ query: input.query, options: { scope: 'docs', depth: 'summary', mode: 'hybrid', limit: end } });
        activeSignal?.throwIfAborted();
        if (result.degraded || (result.effectiveMode && result.effectiveMode !== 'hybrid')) return { candidates: [] };
        return {
          candidates: result.hits.slice(offset, end),
          ...(end < 20 && result.hits.length >= end ? { nextCursor: String(end) } : {}),
        };
      }),
    };
  }

  private async readGeneration(bound: BoundProject, anchor: string, generation?: VectorGenerationId): Promise<VectorGenerationId | null> {
    if (!this.config.catalog) return this.config.readGeneration ? this.config.readGeneration(bound.id)
      : (await this.config.embedding?.embedQuery(anchor))?.model.generationId === 'g1' ? 'g1' : 'g0';
    if (!generation) return null;
    return this.withDb(bound, (db) => {
      const { metadata, documentSources } = vectorGenerationTables(generation);
      const tables = db.prepare<[string, string], string>(
        'SELECT name FROM sqlite_schema WHERE name IN (?,?)',
      ).pluck().all(metadata, documentSources);
      if (tables.length !== 2) return null;
      const current = db.prepare(
        "SELECT 1 FROM " + metadata + " WHERE key='embedding_model_id' AND value!='' " +
        "AND NOT EXISTS (SELECT 1 FROM " + metadata + " WHERE key='vector_invalidation_quarantined' AND value='1')",
      ).get();
      if (!current || (generation === 'g1' && !db.prepare("SELECT 1 FROM vector_generations WHERE id='g1' AND state='ready'").get()))
        return null;
      return generation;
    });
  }

  async read(input: { scope: RecallScopeV1; anchor: string; expectedRevision: string; window?: MemoryCueDocumentWindowRequest }) {
    const unavailable = (invalidationReason: 'scope_revoked' | 'source_forgotten' | 'source_corrected') =>
      ({ status: 'not_available' as const, invalidationReason });
    const coordinate = parseCoordinate(input.anchor);
    const bound = coordinate ? await this.bind(input.scope) : null;
    if (!coordinate || !bound || coordinate.collectionId !== bound.id || coordinate.binding !== bound.binding)
      return unavailable('scope_revoked');
    const generation = await this.readGeneration(bound, coordinate.anchor, coordinate.generation);
    if (!generation) return unavailable('scope_revoked');
    const current = await this.project(bound, coordinate.anchor, generation);
    if (current.failure) return unavailable(current.failure);
    if (current.source.revision !== input.expectedRevision) return unavailable('source_corrected');
    if ((await this.bind(input.scope))?.binding !== bound.binding) return unavailable('scope_revoked');
    return {
      status: 'ok' as const,
      payload: {
        anchor: coordinate.anchor, collectionId: bound.id, sourceRevision: current.source.revision, sourcePath: current.document.sourcePath,
        ...canonicalProjectDocumentWindow(current.document.content, input.window ??
          (current.defaultOffset === undefined ? {} : { offset: current.defaultOffset })),
      },
    };
  }
}
