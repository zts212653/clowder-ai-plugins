import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type LibraryCollectionReadMount,
  type LibraryRegisterInput,
  type LibraryWriteDispatch,
  libraryCollectionManifestSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import { z } from 'zod';
import { memoryDirectory } from '../legacy-markdown-import.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { atomicWriteUtf8 } from '../profile/atomic-profile-write.js';
import { profileUserRelativePath } from '../profile/profile-contract.js';
import { withIndexedLibrary } from './indexed-library-read.js';
import { provisionRegisteredLibrary } from './owned-library-registration.js';
import { libraryProjectVectorRequestKey } from './owned-library-vector-rebuild.js';
import { prepareOwnedCollectionIndex } from './rebuild-owned-collection-index.js';

const autoRebuildPolicy = z.object({ autoRebuild: z.literal(true) });
const archiveable = new Set(['registered', 'active', 'stale', 'blocked']);
const archiveProtected = new Set(['project:cat-cafe', 'global:methods']);
export const librarySensitivityOrder = { restricted: 0, private: 1, internal: 2, public: 3 } as const;
export const legacyCutoverIndex = (generation: string) => 'evidence.legacy-cutover.' + generation + '.sqlite';
type SensitivityInput = Extract<LibraryWriteDispatch, { operation: 'library.sensitivity' }>['input'];

const legacyManifest = libraryCollectionManifestSchema
  .extend({
    id: z.string().regex(/^[a-z]+:[a-z][a-z0-9-]*$/),
    kind: z.enum(['project', 'world', 'domain', 'research', 'global']),
    root: z.string().min(1),
    ownerUserId: z.string().nullish(),
    legacyIndex: z
      .string()
      .regex(/^[a-f0-9]{24}$/u)
      .optional(),
    exclude: z.array(z.string()).optional(),
    reviewPolicy: z
      .object({ authorityCeiling: z.string().min(1), requireOwnerApproval: z.boolean().optional() })
      .passthrough()
      .optional(),
    scannerLevel: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal('auto')]).optional(),
  })
  .refine((manifest) => manifest.id.startsWith(manifest.kind + ':'));

type Manifest = LibraryCollectionReadMount['manifest'] & {
  root: string;
  ownerUserId?: string | null;
  legacyIndex?: string;
  exclude?: readonly string[];
  reviewPolicy?: { authorityCeiling: string; requireOwnerApproval?: boolean };
};

export function parseSavedLibraryCollections(value: unknown) {
  if (!Array.isArray(value)) return [];
  const manifests = new Map<string, z.infer<typeof legacyManifest>>();
  for (const candidate of value) {
    const row = legacyManifest.safeParse(candidate);
    if (row.success && !manifests.has(row.data.id)) manifests.set(row.data.id, row.data);
  }
  return [...manifests.values()];
}

function containsPath(root: string, path: string) {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && !suffix.split(sep).includes('..');
}

function ownedFile(root: string, path: string) {
  const suffix = relative(root, resolve(path));
  if (!suffix || isAbsolute(suffix) || suffix.split(sep).includes('..')) return undefined;
  const parts = suffix.split(sep);
  let target = root;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (!entry || (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory())) return undefined;
  }
  return target;
}

export function createOwnedLibraryCatalog(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'data'>,
  { projectDisplayName, legacyGlobalDbPath }: { projectDisplayName: string; legacyGlobalDbPath?: string },
) {
  const { data } = storage;
  const project = data.projectIndex;
  if (!project) return undefined;
  const root = realpathSync(data.dataDir);
  const { ownerUserId: owner, docsRoot, excludes } = project;
  const now = new Date().toISOString();
  const projectDefault = lstatSync(docsRoot, { throwIfNoEntry: false })?.isDirectory();
  const canonicalProjectRoot = projectDefault ? realpathSync(docsRoot) : undefined;
  function projectChildRoot(path?: string) {
    if (!canonicalProjectRoot || !path || !isAbsolute(path)) return;
    try {
      const canonical = realpathSync(path);
      if (relative(canonicalProjectRoot, canonical) && containsPath(canonicalProjectRoot, canonical) &&
        lstatSync(canonical, { throwIfNoEntry: false })?.isDirectory()) return canonical;
    } catch {
      // Registration reports unavailable or inaccessible source paths.
    }
  }
  const library = join(root, 'library');
  const registry = join(library, 'collections.json');
  const rebuildingCollections = new Set<string>();
  let projectRebuilds = 0;

  const libraryPath = (id: string, generation?: Manifest['legacyIndex']) =>
    join(root, 'library', id.replace(':', '-'), generation ? legacyCutoverIndex(generation) : 'evidence.sqlite');

  function saved() {
    const file = ownedFile(root, registry);
    if (!file) return [];
    try {
      return parseSavedLibraryCollections(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      return [];
    }
  }

  function entries(): (Omit<LibraryCollectionReadMount, 'manifest'> & { manifest: Manifest })[] {
    const global =
      data.globalDbPath && data.globalDbPath !== ':memory:' ? ownedFile(root, data.globalDbPath) : undefined;
    const manifest = new Map<string, Manifest>();
    const add = (entry: Manifest) => {
      manifest.set(entry.id, entry);
    };
    const standard = { scannerLevel: 0, createdAt: now, updatedAt: now };
    const validated = { authorityCeiling: 'validated', requireOwnerApproval: false };
    const privateIndex = { authorityCeiling: 'validated', requireOwnerApproval: true };
    add({
      ...standard,
      id: 'project:cat-cafe',
      kind: 'project',
      name: 'cat-cafe',
      displayName: projectDisplayName,
      root: docsRoot,
      sensitivity: 'internal',
      status: projectRebuilds ? 'indexing' : 'active',
      ...(excludes?.length ? { exclude: excludes } : {}),
      indexPolicy: { autoRebuild: true },
      reviewPolicy: validated,
    });
    if (global)
      add({
        ...standard,
        id: 'global:methods',
        kind: 'global',
        name: 'methods',
        displayName: 'Global Methods',
        root: dirname(legacyGlobalDbPath && legacyGlobalDbPath !== ':memory:' ? legacyGlobalDbPath : global),
        sensitivity: 'internal',
        indexPolicy: { autoRebuild: false },
        reviewPolicy: validated,
      });
    const personalPath = data.globalKnowledge?.personalDbPath ?? libraryPath('domain:personal-memory');
    if (ownedFile(root, personalPath))
      add({
        ...standard,
        id: 'domain:personal-memory',
        kind: 'domain',
        name: 'personal-memory',
        displayName: 'Personal Local Memory',
        root: data.globalKnowledge?.memoryRoot ?? dirname(personalPath),
        sensitivity: 'private',
        ownerUserId: data.globalKnowledge?.ownerUserId ?? owner,
        indexPolicy: { autoRebuild: false },
        reviewPolicy: privateIndex,
      });
    const profilePath = libraryPath('domain:user-profile');
    if (ownedFile(root, profilePath))
      add({
        ...standard,
        id: 'domain:user-profile',
        kind: 'domain',
        name: 'user-profile',
        displayName: 'Canonical User Profile',
        root: join(root, profileUserRelativePath(owner)),
        sensitivity: 'private',
        ownerUserId: owner,
        status: 'active',
        indexPolicy: { autoRebuild: true },
        reviewPolicy: privateIndex,
      });
    for (const entry of saved()) {
      const builtin = manifest.get(entry.id);
      if (builtin) {
        const archiveStatus =
          !archiveProtected.has(entry.id) && entry.status !== 'indexing' && entry.status !== undefined
            ? entry.status
            : builtin.status;
        add({
          ...builtin,
          status: archiveStatus,
          sensitivity: entry.sensitivity,
          ownerUserId: entry.ownerUserId ?? builtin.ownerUserId ?? owner,
          updatedAt: entry.updatedAt,
        });
        continue;
      }
      const privateEntry = entry.sensitivity === 'private' || entry.sensitivity === 'restricted';
      add(privateEntry && entry.ownerUserId == null ? { ...entry, ownerUserId: owner } : entry);
    }
    const diary = libraryPath('world:diary');
    if (!manifest.has('world:diary') && ownedFile(root, diary))
      add({
        ...standard,
        id: 'world:diary',
        kind: 'world',
        name: 'diary',
        displayName: 'World Diary',
        root: dirname(diary),
        sensitivity: 'private',
        ownerUserId: data.diaryOwnerUserId ?? owner,
        indexPolicy: { autoRebuild: false },
        reviewPolicy: privateIndex,
      });
    return Array.from(manifest.values(), (entry) => {
      const path =
        entry.id === 'project:cat-cafe'
          ? storage.db.name
          : entry.id === 'global:methods'
            ? global
            : entry.id === 'domain:personal-memory'
              ? personalPath
              : libraryPath(entry.id, entry.legacyIndex);
      return {
        manifest: rebuildingCollections.has(entry.id) ? { ...entry, status: 'indexing' } : entry,
        sqlitePath: path && path !== ':memory:' && entry.status !== 'archived' ? ownedFile(root, path) : undefined,
        defaultTarget: Boolean(projectDefault && relative(docsRoot, entry.root) === ''),
      };
    });
  }

  function permitted({ manifest }: LibraryCollectionReadMount, userId: string, privateAccess: boolean) {
    return (
      manifest.sensitivity === 'public' ||
      manifest.sensitivity === 'internal' ||
      (privateAccess && userId === owner && userId === manifest.ownerUserId)
    );
  }

  function visibleEntries(userId: string, privateAccess: boolean, collectionId?: string) {
    return entries().filter(
      (entry) => (!collectionId || entry.manifest.id === collectionId) && permitted(entry, userId, privateAccess),
    );
  }

  function publishManifest(manifest: Manifest, patch: Partial<Manifest>) {
    const unavailable = { status: 503, error: 'Library registry unavailable' } as const;
    const directory = lstatSync(library, { throwIfNoEntry: false });
    if (!directory) mkdirSync(library);
    else if (!directory.isDirectory()) return unavailable;
    const file = lstatSync(registry, { throwIfNoEntry: false });
    if (file && !file.isFile()) return unavailable;
    let rows: unknown;
    try {
      rows = file ? JSON.parse(readFileSync(registry, 'utf8')) : [];
    } catch {
      return unavailable;
    }
    if (!Array.isArray(rows)) return unavailable;
    const records: unknown[] = rows;
    const matches = records.flatMap((entry, index) =>
      entry && typeof entry === 'object' && 'id' in entry && entry.id === manifest.id ? [{ entry, index }] : [],
    );
    if (matches.length > 1) return unavailable;
    const published = { ...manifest, ...patch };
    const original = matches[0];
    if (original) records[original.index] = { ...original.entry, ...patch };
    else records.push(published);
    atomicWriteUtf8(registry, JSON.stringify(records, null, 2) + '\n');
    return { manifest: published };
  }

  function vectorRebuildMounts() {
    return entries().flatMap(({ manifest, sqlitePath }) =>
      manifest.status === 'stale' && sqlitePath && (!manifest.ownerUserId || manifest.ownerUserId === owner)
        ? [{ manifest, sqlitePath }]
        : [],
    );
  }
  return {
    ownerUserId: owner,
    projectChildRoot,
    projectChildCollectionRoots() {
      return saved().map(({ root }) => projectChildRoot(root)).filter((path) => path !== undefined);
    },
    externalAutoRebuildIds() {
      return saved().filter((manifest) => autoRebuildPolicy.safeParse(manifest.indexPolicy).success &&
        manifest.status !== 'archived' && (!manifest.ownerUserId || manifest.ownerUserId === owner) &&
        lstatSync(manifest.root, { throwIfNoEntry: false })?.isDirectory()).map(({ id }) => id);
    },
    vectorRebuildMounts,
    queueProjectVectorRebuild() {
      storage.db
        .prepare('INSERT OR REPLACE INTO embedding_meta(key,value) VALUES (?,?)')
        .run(libraryProjectVectorRequestKey, randomUUID());
    },
    finishVectorRebuild(collectionId: string, sqlitePath: string) {
      const current = vectorRebuildMounts().find(
        (mount) => mount.manifest.id === collectionId && mount.sqlitePath === sqlitePath,
      );
      if (!current) return false;
      const result = publishManifest(current.manifest, { status: 'active', updatedAt: new Date().toISOString() });
      return 'manifest' in result;
    },
    getSavedManifest(id: string) {
      return saved().find((manifest) => manifest.id === id);
    },
    async register(
      userId: string,
      input: LibraryRegisterInput,
      assertCurrent: () => Promise<void>,
      reviewPolicy = { authorityCeiling: 'validated', requireOwnerApproval: true },
    ) {
      if (userId !== owner) return { status: 403, error: 'Owner required' } as const;
      const { id, name, displayName, kind, exclude } = input;
      if (archiveProtected.has(id) || entries().some(({ manifest }) => manifest.id === id))
        return { status: 409, error: 'Collection "' + id + '" already exists' } as const;
      let sourceRoot: string;
      if (input.root === undefined) {
        sourceRoot = await memoryDirectory(root, 'library/sources/' + id.replace(':', '-'), true);
      } else {
        if (!isAbsolute(input.root)) return { status: 400, error: 'Root path must be absolute' } as const;
        try {
          sourceRoot = realpathSync(input.root);
          if (!lstatSync(sourceRoot).isDirectory() || containsPath(root, sourceRoot) || containsPath(sourceRoot, root))
            return {
              status: 400,
              error: 'Root path must be an external directory outside the plugin installation',
            } as const;
        } catch {
          return { status: 400, error: 'Root path is not an accessible directory' } as const;
        }
      }
      const sensitivity = input.sensitivity ?? 'private';
      const ownerUserId = sensitivity === 'private' || sensitivity === 'restricted' ? owner : undefined;
      const timestamp = new Date().toISOString();
      const manifest: Manifest = {
        id,
        name,
        kind,
        displayName,
        root: sourceRoot,
        sensitivity,
        ownerUserId,
        status: 'registered',
        ...(exclude?.length ? { exclude } : {}),
        scannerLevel: input.scannerLevel ?? 'auto',
        indexPolicy: { autoRebuild: input.indexPolicy?.autoRebuild === true },
        reviewPolicy,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await assertCurrent();
      if (!(await provisionRegisteredLibrary(root, id, sourceRoot)))
        return { status: 409, error: 'A private index already exists for collection "' + id + '"' } as const;
      await assertCurrent();
      return publishManifest(manifest, {});
    },
    setSensitivity(userId: string, input: SensitivityInput) {
      if (userId !== owner) return { status: 403, error: 'Owner required' } as const;
      const { collectionId, sensitivity, confirm } = input;
      const mount = entries().find(({ manifest }) => manifest.id === collectionId);
      if (!mount || (mount.manifest.ownerUserId && mount.manifest.ownerUserId !== owner))
        return { status: 404, error: 'Collection "' + collectionId + '" not found' } as const;
      const from = mount.manifest.sensitivity;
      const difference = librarySensitivityOrder[sensitivity] - librarySensitivityOrder[from];
      const direction = difference > 0 ? 'widening' : difference < 0 ? 'narrowing' : 'none';
      if (direction === 'widening' && !confirm)
        return {
          status: 409,
          direction,
          from,
          to: sensitivity,
          requiresConfirmation: true,
          message:
            'Widening from ' +
            from +
            ' to ' +
            sensitivity +
            ' makes data visible to more contexts. Send confirm: true to proceed.',
        } as const;
      if (direction === 'none') return { direction, from, to: sensitivity };
      const ownerUserId =
        sensitivity === 'private' || sensitivity === 'restricted' ? owner : mount.manifest.ownerUserId;
      const updated = publishManifest(mount.manifest, {
        sensitivity,
        ownerUserId,
        updatedAt: new Date().toISOString(),
      });
      return 'status' in updated ? updated : { direction, from, to: sensitivity };
    },
    async rebuildOwnedCollection(
      userId: string,
      collectionId: string,
      force: boolean,
      assertCurrent: () => Promise<void>,
      queueVectors = false,
      commit: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
    ) {
      if (userId !== owner) return { status: 403, error: 'Owner required' } as const;
      const mount = entries().find(({ manifest }) => manifest.id === collectionId);
      if (!mount || (mount.manifest.ownerUserId && mount.manifest.ownerUserId !== owner))
        return { status: 404, error: 'Collection "' + collectionId + '" not found' } as const;
      if (mount.manifest.status === 'archived')
        return { status: 400, error: 'Archived collection must be restored before rebuild' } as const;
      if (collectionId === 'global:methods' || collectionId === 'domain:personal-memory')
        return { status: 503, error: 'Global knowledge index rebuild unavailable' } as const;
      const external = collectionId !== 'domain:user-profile' && saved().some(({ id }) => id === collectionId);
      if (rebuildingCollections.has(collectionId))
        return { status: 409, error: 'Collection rebuild is already running' } as const;
      rebuildingCollections.add(collectionId);
      try {
        await assertCurrent();
        const prepared = await prepareOwnedCollectionIndex(mount, external, force, assertCurrent, queueVectors);
        if (typeof prepared !== 'function') return prepared;
        return await commit(async () => {
          await assertCurrent();
          const current = entries().find(({ manifest }) => manifest.id === collectionId);
          if (!current || current.sqlitePath !== mount.sqlitePath || current.manifest.root !== mount.manifest.root ||
            current.manifest.updatedAt !== mount.manifest.updatedAt ||
            current.manifest.sensitivity !== mount.manifest.sensitivity ||
            current.manifest.ownerUserId !== mount.manifest.ownerUserId) {
            return { status: 409, error: 'Collection changed during rebuild' } as const;
          }
          const result = prepared();
          const saved = publishManifest(current.manifest, {
            status: result.nextStatus,
            updatedAt: new Date().toISOString(),
          });
          return 'status' in saved ? saved : result.response;
        });
      } finally {
        rebuildingCollections.delete(collectionId);
      }
    },
    async runProjectRebuild<T>(rebuild: () => Promise<T>) {
      projectRebuilds++;
      try {
        return await rebuild();
      } finally {
        projectRebuilds--;
      }
    },
    setArchiveStatus(userId: string, collectionId: string, archive: boolean) {
      if (userId !== owner) return { status: 403, error: 'Owner required' } as const;
      const mount = entries().find(({ manifest }) => manifest.id === collectionId);
      if (!mount || (mount.manifest.ownerUserId && mount.manifest.ownerUserId !== owner))
        return { status: 404, error: `Collection "${collectionId}" not found` } as const;
      if (archive && archiveProtected.has(collectionId))
        return { status: 400, error: `Cannot archive built-in collection "${collectionId}"` } as const;
      const from = mount.manifest.status ?? 'active';
      const status = archive ? 'archived' : 'registered';
      if (archive ? !archiveable.has(from) : from !== 'archived')
        return { status: 400, error: `Invalid transition: ${from} → ${status}` } as const;
      const restoredPath =
        collectionId === 'domain:personal-memory'
          ? (data.globalKnowledge?.personalDbPath ?? libraryPath(collectionId, mount.manifest.legacyIndex))
          : libraryPath(collectionId, mount.manifest.legacyIndex);
      if (!archive) {
        const indexPath = ownedFile(root, restoredPath);
        try {
          const evidenceTable = withIndexedLibrary({ ...mount, sqlitePath: indexPath }, (index) =>
            index.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='evidence_docs'").get(),
          );
          if (!evidenceTable) return { status: 503, error: 'Collection index unavailable for restoration' } as const;
        } catch {
          return { status: 503, error: 'Collection index unavailable for restoration' } as const;
        }
      }

      return publishManifest(mount.manifest, { status, updatedAt: new Date().toISOString() });
    },
    visible(userId: string, privateAccess: boolean, collectionId?: string): LibraryCollectionReadMount[] {
      return visibleEntries(userId, privateAccess, collectionId);
    },
    statusCollections(userId: string, privateAccess: boolean) {
      return visibleEntries(userId, privateAccess).map(({ manifest: { id, root, status } }) => ({ id, root, status }));
    },
    documentScope(userId: string, privateAccess: boolean, collectionId: string) {
      const all = entries();
      const mount = all.find((entry) => entry.manifest.id === collectionId && permitted(entry, userId, privateAccess));
      if (!mount?.sqlitePath || mount.manifest.status === 'archived' || mount.manifest.status === 'blocked')
        return undefined;
      return {
        ...mount,
        sqlitePath: mount.sqlitePath,
        roots: all.map(({ manifest }) => ({
          id: manifest.id,
          root: manifest.root,
        })),
      };
    },
  };
}

export type OwnedLibraryCatalog = NonNullable<ReturnType<typeof createOwnedLibraryCatalog>>;
