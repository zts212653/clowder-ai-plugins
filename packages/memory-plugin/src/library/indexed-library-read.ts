import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  type LibraryCollectionReadMount,
  type PerspectiveSearchResult,
  perspectiveReadRefSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { getEvidenceReadRef } from '../governance/governance-source-files.js';
import { memorySqliteBinding } from '../sqlite-binding-path.js';

export const homeCollection = 'project:cat-cafe';
export const baselineLibraryAnchor = (anchor: string) => !anchor.toLowerCase().startsWith('distilled:');
export function indexedThreadId(anchor: string) {
  const id = anchor.trim();
  if (id.startsWith('thread:') || id.startsWith('thread-')) return id.slice(7).trim() || undefined;
  return id.startsWith('thread_') ? id : undefined;
}
export type IndexedMount = LibraryCollectionReadMount & { manifest: { root: string } };
export const publicIndexedMount = (mount: LibraryCollectionReadMount): mount is IndexedMount =>
  typeof mount.manifest.root === 'string' &&
  (mount.manifest.sensitivity === 'public' || mount.manifest.sensitivity === 'internal') &&
  mount.manifest.status !== 'archived' && mount.manifest.status !== 'blocked';

export type IndexedRow = {
  anchor: string;
  title: string;
  kind: string;
  summary: string | null;
  keywords: string | null;
  source_path: string | null;
  drill_down_json: string | null;
};

export const indexedRowFields = 'anchor,title,kind,summary,keywords,source_path,drill_down_json';

export function indexedCollectionPredicate(mount: IndexedMount): string {
  return `(collection_id IS NULL OR collection_id=?) ${mount.manifest.id === homeCollection ? 'AND world_id IS NULL' : ''}`;
}

export function selectIndexedEvidence(db: Database.Database, mount: IndexedMount): Database.Statement<[string, string], IndexedRow> {
  return db.prepare<[string, string], IndexedRow>(`
    SELECT ${indexedRowFields} FROM evidence_docs WHERE anchor=? COLLATE NOCASE AND ${indexedCollectionPredicate(mount)}${threadRecallDocumentGuard(db, 'evidence_docs.anchor')}
  `);
}

export function openIndexedLibrary(path: string): Database.Database {
  return new Database(path, { readonly: true, fileMustExist: true, nativeBinding: memorySqliteBinding() });
}

export function withIndexedLibrary<T>(
  mount: LibraryCollectionReadMount,
  work: (db: Database.Database) => T,
  home?: Database.Database,
): T | null {
  if (home && mount.manifest.id === homeCollection) return work(home);
  if (!mount.sqlitePath) return null;
  const db = openIndexedLibrary(mount.sqlitePath);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const indexedDrill = z.object({ tool: z.string(), params: z.record(z.unknown()), hint: z.string() });

export function projectIndexedRow(
  mount: IndexedMount,
  row: IndexedRow,
  summary = row.summary ?? undefined,
): PerspectiveSearchResult['items'][number] {
  const { id, root } = mount.manifest;
  let drillDown: z.infer<typeof indexedDrill> | undefined;
  try {
    const parsed = indexedDrill.safeParse(row.drill_down_json && JSON.parse(row.drill_down_json));
    drillDown = parsed.success ? parsed.data : undefined;
  } catch {
    // Old indexes may lack a valid stored reader for individual rows.
  }
  const local = row.source_path && relative(resolve(root), resolve(root, row.source_path));
  const contained = local && !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep);
  const sourcePath = contained ? local.split(sep).join('/') : undefined;
  const explicit = drillDown?.tool === 'cat_cafe_read_memory'
    ? perspectiveReadRefSchema.safeParse(drillDown.params.ref)
    : undefined;
  const baseReadRef = explicit?.success
    ? explicit.data
    : getEvidenceReadRef({ kind: row.kind, sourcePath: sourcePath ?? null, drillDown, docsRoot: root });
  let readRef = baseReadRef;
  if (baseReadRef?.kind === 'file') {
    const path = sourcePath && (id !== homeCollection
      ? 'cat-cafe://collection/' + encodeURIComponent(id) + '/' + sourcePath.split('/').map(encodeURIComponent).join('/')
      : basename(root) === 'docs' && !sourcePath.startsWith('docs/') ? 'docs/' + sourcePath : sourcePath);
    const original = baseReadRef.path.replaceAll('\\', '/');
    readRef = path && (original === path || original === sourcePath) ? { ...baseReadRef, path } : undefined;
  }
  return {
    anchor: row.anchor,
    title: row.title,
    ...(summary === undefined ? {} : { summary }),
    ...(sourcePath ? { sourcePath } : {}),
    ...(readRef ? { readRef } : {}),
    ...(drillDown && drillDown.tool !== 'cat_cafe_read_file_slice' ? { drillDown } : {}),
  };
}

export type IndexedGraphEdge = {
  from_anchor: string;
  to_anchor: string;
  relation: string;
  from_collection_id: string | null;
  to_collection_id: string | null;
  edge_sensitivity: string | null;
  provenance: string | null;
  traversal_count: number | null;
  last_traversed_at: string | null;
};

export function readIndexedEdges(db: Database.Database, anchor: string) {
  const columns = new Set(db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('edges')").all()
    .map(({ name }) => name));
  if (!columns.has('relation')) return [];
  const optional = ['from_collection_id', 'to_collection_id', 'edge_sensitivity', 'provenance', 'traversal_count', 'last_traversed_at'];
  const extra = optional.map((name) => columns.has(name) ? name : `NULL AS ${name}`).join(',');
  return db.prepare<[string, string], IndexedGraphEdge>(`
    SELECT from_anchor,to_anchor,CASE WHEN relation='related' THEN 'related_to' ELSE relation END AS relation,${extra}
    FROM edges WHERE from_anchor=? COLLATE NOCASE OR to_anchor=? COLLATE NOCASE
  `).all(anchor, anchor);
}

const edgeBase: Record<string, number> = { wikilink: 1, doc_link: 0.9, feature_ref: 1.1, related_to: 0.8, blocked_by: 0.7 };
export function libraryGraphEdgeWeight(edge: IndexedGraphEdge) {
  const days = edge.last_traversed_at && (Date.now() - Date.parse(edge.last_traversed_at)) / 86_400_000;
  const recency = typeof days === 'number' && Number.isFinite(days) ? 30 / (30 + Math.max(0, days)) : 0;
  return (edgeBase[edge.relation] ?? 1) + 0.05 * (edge.traversal_count ?? 0) * recency;
}
