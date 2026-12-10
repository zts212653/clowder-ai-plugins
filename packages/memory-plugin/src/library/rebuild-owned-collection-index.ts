import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { writeEvidenceItems } from '@clowder-ai/plugin-memory-contract/index-writes';
import type { LibraryCollectionReadMount } from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import { extractFrontmatter, extractSupersedes } from '../indexer/CatCafeScannerParsing.js';
import { resolveCollectionScanner } from '../indexer/collection-scanner.js';
import type { ScannedEvidence } from '../indexer/interfaces.js';
import { type SecretFinding, SecretScanner } from '../indexer/SecretScanner.js';
import { indexVectorRetirement } from '../operations/index-vector-retirement.js';
import { memorySqliteBinding } from '../sqlite-binding-path.js';

type RebuildMount = LibraryCollectionReadMount & {
  manifest: { root: string; exclude?: readonly string[]; reviewPolicy?: { authorityCeiling: string } };
};
export const libraryVectorRequestKey = 'library_vector_rebuild_revision';
const portablePath = (path: string | null | undefined) => path?.replaceAll('\\', '/');

export async function prepareOwnedCollectionIndex(
  { manifest, sqlitePath }: RebuildMount,
  external: boolean,
  force: boolean,
  assertCurrent: () => Promise<void>,
  queueVectors: boolean,
) {
  const { id, root, sensitivity } = manifest;
  if (
    !sqlitePath ||
    !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
    relative(root, realpathSync(root)) !== ''
  )
    return { status: 503, error: 'Collection source or private index unavailable' } as const;

  const scanner = resolveCollectionScanner({
    id,
    root,
    scannerLevel: manifest.scannerLevel,
    exclude: manifest.exclude?.slice(),
  });
  const clean = new Map<string, ScannedEvidence[]>();
  const rejected = new Set<string>();
  const secretFindings: SecretFinding[] = [];
  let count = 0;
  for (const entry of scanner.discover(root)) {
    if (count++ % 32 === 0) {
      await yieldToIo();
      await assertCurrent();
    }
    const findings = SecretScanner.scan(entry.rawContent, entry.item.sourcePath ?? entry.item.anchor);
    if (findings.length) {
      rejected.add(entry.item.anchor);
      secretFindings.push(...findings);
      continue;
    }
    const candidates = clean.get(entry.item.anchor);
    if (candidates) candidates.push(entry);
    else clean.set(entry.item.anchor, [entry]);
  }
  const blocked = secretFindings.length > 0 && (!external || !clean.size);
  if (blocked) clean.clear();
  return () => {
    const db = new Database(sqlitePath, { fileMustExist: true, nativeBinding: memorySqliteBinding() });
    try {
      const prefix = id + ':';
      const prior = db.prepare<
        [string, string],
        { anchor: string; path: string | null; hash: string | null; authority: string | null }
      >(
        'SELECT anchor,source_path AS path,source_hash AS hash,authority FROM evidence_docs WHERE substr(anchor,1,length(?))=?',
      );
      const retireDocument = indexVectorRetirement(db, 'document');
      const retirePassage = indexVectorRetirement(db, 'passage');
      const hasVectors = Boolean(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('evidence_vectors','evidence_vectors_g1')").get(),
      );
      const getPassages = db
        .prepare<[string], string>('SELECT passage_id FROM evidence_passages WHERE doc_anchor=?')
        .pluck();
      const deletePassages = db.prepare('DELETE FROM evidence_passages WHERE doc_anchor=?');
      const deleteDocument = db.prepare('DELETE FROM evidence_docs WHERE anchor=?');
      const deleteEdges = db.prepare(
        "DELETE FROM edges WHERE relation='supersedes' AND provenance='frontmatter' AND substr(from_anchor,1,length(?))=?",
      );
      const addEdge = db.prepare(
        "INSERT OR IGNORE INTO edges(from_anchor,to_anchor,relation,from_collection_id,to_collection_id,edge_sensitivity,provenance,created_at) VALUES (?,?,'supersedes',?,?,?,'frontmatter',?)",
      );
      return db
        .transaction(() => {
          const rows = new Map(prior.all(prefix, prefix).map((row) => [row.anchor, row]));
          const retire = (anchor: string) => {
            for (const passage of getPassages.all(anchor)) retirePassage(JSON.stringify([anchor, passage]));
            deletePassages.run(anchor);
            retireDocument(anchor);
          };
          let removed = 0;
          for (const anchor of rows.keys()) {
            if (clean.has(anchor)) continue;
            retire(anchor);
            removed += deleteDocument.run(anchor).changes;
          }
          deleteEdges.run(prefix, prefix);
          const authority = manifest.reviewPolicy?.authorityCeiling ?? 'validated';
          const now = new Date().toISOString();
          const indexed = [];
          for (const [anchor, candidates] of clean) {
            const existing = rows.get(anchor);
            const oldPath = portablePath(existing?.path);
            const matches = existing && candidates.find(({ item }) => portablePath(item.sourcePath) === oldPath);
            const { item, rawContent } =
              matches ??
              candidates.reduce((first, next) =>
                (next.item.sourcePath ?? '') < (first.item.sourcePath ?? '') ? next : first,
              );
            const hash = createHash('sha256').update(rawContent).digest('hex');
            const changed = existing && (existing.hash !== hash || oldPath !== portablePath(item.sourcePath));
            if (changed) {
              retire(anchor);
              if (oldPath !== portablePath(item.sourcePath)) deleteDocument.run(anchor);
            }
            if (force || !existing || changed || existing.authority !== authority) {
              indexed.push({ ...item, sourceHash: hash, updatedAt: now, authority });
            }
            for (const reference of extractSupersedes(extractFrontmatter(rawContent))) {
              const to = reference.startsWith(prefix) ? reference : prefix + reference;
              if (to !== anchor) addEdge.run(anchor, to, id, id, sensitivity, now);
            }
          }
          if (indexed.length) {
            writeEvidenceItems(db, indexed);
            if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='entity_registry'").get())
              new EntityRegistryStore(db).refreshMentions(indexed.map(({ anchor }) => anchor));
          }
          const pendingVectors = queueVectors && clean.size > 0;
          if (pendingVectors) {
            db.prepare('INSERT OR REPLACE INTO embedding_meta(key,value) VALUES (?,?)').run(
              libraryVectorRequestKey,
              randomUUID(),
            );
          } else if (blocked || !clean.size) {
            db.prepare('DELETE FROM embedding_meta WHERE key=?').run(libraryVectorRequestKey);
          }
          const nextStatus = blocked
            ? 'blocked'
            : pendingVectors || (hasVectors && (indexed.length || removed || manifest.status === 'stale'))
              ? 'stale'
              : 'active';
          return {
            nextStatus,
            response: {
              indexed: indexed.length,
              skipped: clean.size - indexed.length,
              blocked,
              secretFindings,
              ...(external && rejected.size ? { rejectedAnchors: [...rejected] } : {}),
            },
          } as const;
        })
        .immediate();
    } finally {
      db.close();
    }
  };
}
