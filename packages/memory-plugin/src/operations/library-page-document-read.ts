import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { libraryPageDocumentDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { matchGlob } from '../indexer/CatCafeScanner.js';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import { withReader } from './library-read.js';

const unavailable = { status: 404, error: 'Unavailable' } as const;
const protectedNames = [/^\.env/, /\.pem$/, /\.key$/, /^id_rsa/];
const protectedDirectories = new Set(['.git', 'secrets']);
const guard = (path: string) =>
  path
    .split(sep)
    .some((segment) => protectedDirectories.has(segment) || protectedNames.some((pattern) => pattern.test(segment)));
const isTaste = (path: string) =>
  /(?:^|\/)(?:private\/taste|taste\/vignettes)(?:\/|$)/.test(path.replaceAll('\\', '/'));
const contained = (root: string, path: string) => {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
};

type DocumentScope = NonNullable<ReturnType<OwnedLibraryCatalog['documentScope']>>;

async function sourcePath(scope: DocumentScope, source: string, canonical: string) {
  const { manifest, roots } = scope;
  const declaredRoot = resolve(manifest.root);
  const declaredPath = resolve(declaredRoot, source);
  const declaredRelative = relative(declaredRoot, declaredPath);
  const excluded = (path: string) => manifest.exclude?.some((pattern) => matchGlob(pattern, path));
  if (
    !contained(declaredRoot, declaredPath) ||
    guard(declaredRelative) ||
    isTaste(source) ||
    excluded(source) ||
    excluded(declaredRelative)
  )
    return null;
  const otherRoots = roots.filter(({ id }) => id !== manifest.id);
  for (const other of otherRoots) {
    const child = resolve(other.root);
    if (child !== declaredRoot && contained(declaredRoot, child) && contained(child, declaredPath)) return null;
  }
  const path = await realpath(declaredPath);
  const canonicalRelative = relative(canonical, path);
  if (
    !contained(canonical, path) ||
    guard(canonicalRelative) ||
    isTaste(canonicalRelative) ||
    excluded(canonicalRelative)
  )
    return null;
  for (const other of otherRoots) {
    const child = await realpath(other.root).catch(() => undefined);
    if (child && child !== canonical && contained(canonical, child) && contained(child, path)) return null;
  }
  if (!/\.(?:md|mdx|txt|rst|adoc)$/i.test(path) || !(await stat(path)).isFile()) return null;
  return path;
}

async function boundedPreview(path: string) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const limit = 131_072;
    const truncated = size > limit;
    const prefix = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    const bytes = prefix.subarray(0, bytesRead);
    if (bytes.includes(0)) return null;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
    } catch {
      return null;
    }
    return { content: bytes.toString('utf-8'), truncated };
  } finally {
    await handle.close();
  }
}

async function currentScopeFingerprint(scope: DocumentScope) {
  const root = await realpath(scope.manifest.root);
  return {
    root,
    fingerprint: JSON.stringify([
      scope.sqlitePath,
      scope.manifest.id,
      scope.manifest.root,
      root,
      scope.manifest.sensitivity,
      scope.manifest.ownerUserId,
      scope.manifest.status,
      scope.manifest.exclude,
      scope.roots,
    ]),
  };
}

/** Resolve an exact saved anchor to its admitted current file; do not rerank or use indexed text as its source. */
export function createOwnedPageDocumentRead(catalog: OwnedLibraryCatalog, owner: string) {
  return async (value: unknown, actor?: PluginActionContext) => {
    const request = libraryPageDocumentDispatchSchema.parse(value);
    if (request.operation !== 'library.search_document') return unavailable;
    if (actor?.catId !== 'user' || actor.userId !== owner) throw new Error('memory_source_access_denied');
    const { collection, anchor } = request.input;
    const current = () => catalog.documentScope(owner, actor.ownerAuthProvenance === 'strict', collection);
    try {
      await actor.assertCurrent();
      const scope = current();
      if (!scope) return unavailable;
      const { root, fingerprint } = await currentScopeFingerprint(scope);
      const row = withReader(scope, (db) =>
        db
          .prepare<
            [string],
            {
              anchor: string;
              kind: string;
              title: string;
              sourcePath: string | null;
            }
          >('SELECT anchor,kind,title,source_path AS sourcePath FROM evidence_docs WHERE anchor=? COLLATE NOCASE')
          .get(anchor),
      );
      if (!row?.sourcePath || row.anchor !== anchor || /^(thread|session)$/.test(row.kind)) return unavailable;
      const path = await sourcePath(scope, row.sourcePath, root);
      if (!path) return unavailable;
      const preview = await boundedPreview(path);
      if (!preview) return unavailable;
      const after = current();
      if (!after || (await currentScopeFingerprint(after)).fingerprint !== fingerprint) return unavailable;
      await actor.assertCurrent();
      return { title: row.title, ...preview };
    } catch {
      return unavailable;
    }
  };
}
