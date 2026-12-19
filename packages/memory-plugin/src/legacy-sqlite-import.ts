import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import type { MemoryHostPorts } from './host-port.js';
import {
  importMemoryMarkdown,
  importMemoryMarkers,
  importPrivateTaste,
  memoryDirectory,
} from './legacy-markdown-import.js';
import { lateLegacyLibraryIndexes, reconcileLegacyLibraryCollections } from './library/legacy-library-catalog.js';
import { legacyCutoverIndex, parseSavedLibraryCollections } from './library/owned-library-catalog.js';
import { atomicWriteUtf8 } from './profile/atomic-profile-write.js';
import { memorySqliteBinding } from './sqlite-binding-path.js';

async function readLibraryRegistry(path: string, strict = false): Promise<unknown[] | undefined> {
  if (!(await regularFile(path))) return undefined;
  try {
    const decoded: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (Array.isArray(decoded)) return decoded;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (strict) throw new Error('Memory library catalog is invalid during cold cutover');
}

async function regularFile(path: string) {
  const info = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (info && !info.isFile()) throw new Error('Memory SQLite path must be a regular file: ' + basename(path));
  return info && [info.dev, info.ino, info.size, info.mtimeNs].join(':');
}

/** Install a cold legacy SQLite snapshot without opening or generating sidecars beside it. */
async function adoptLegacyDatabase(dataPath: string, filename: string, legacyPath: string) {
  const owned = join(dataPath, filename);
  const [existing] = await Promise.all([regularFile(owned), regularFile(owned + '-wal'), regularFile(owned + '-shm')]);
  if (existing || legacyPath === ':memory:') return owned;

  const before = await Promise.all([regularFile(legacyPath), regularFile(legacyPath + '-wal')]);
  if (!before[0]) return owned;
  const stage = await mkdtemp(join(dataPath, '.memory-import-'));
  try {
    const source = join(stage, 'legacy.sqlite');
    const snapshot = join(stage, 'snapshot.sqlite');
    await copyFile(legacyPath, source, constants.COPYFILE_EXCL);
    if (before[1]) await copyFile(legacyPath + '-wal', source + '-wal', constants.COPYFILE_EXCL);
    const after = await Promise.all([regularFile(legacyPath), regularFile(legacyPath + '-wal')]);
    if (before.some((stamp, index) => stamp !== after[index])) {
      throw new Error('Memory legacy SQLite changed during cold import: ' + filename);
    }
    const db = new Database(source, { readonly: true, fileMustExist: true, nativeBinding: memorySqliteBinding() });
    try {
      await db.backup(snapshot);
    } finally {
      db.close();
    }
    // Publish only a completed backup. Never replace an existing private database.
    await link(snapshot, owned);
    return owned;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function installMemorySqlite(
  dataPath: string,
  evidencePath: string,
  eventPath: string,
  data?: MemoryHostPorts['memoryData'],
  options?: { reconcileLibraryCatalog?: boolean },
) {
  await mkdir(dataPath, { recursive: true });
  const directory = await realpath(dataPath);
  const evidence = await adoptLegacyDatabase(directory, 'evidence.sqlite', evidencePath);
  const events = await adoptLegacyDatabase(directory, 'event-memory.sqlite', eventPath);
  if (!data) return { evidence, events };
  const globalDbPath =
    data.globalDbPath && (await adoptLegacyDatabase(directory, 'global_knowledge.sqlite', data.globalDbPath));
  const library = await memoryDirectory(directory, 'library', true);
  const legacyLibrary = await memoryDirectory(data.dataDir, 'library', false);
  const registry = join(library, 'collections.json');
  const legacyRegistry = legacyLibrary && join(legacyLibrary, 'collections.json');
  const cutoverReceipt = join(library, '.legacy-catalog-adopted');
  const cutoverComplete = Boolean(await regularFile(cutoverReceipt));
  const isColdCutover = options?.reconcileLibraryCatalog === true && !cutoverComplete;
  let rows = await readLibraryRegistry(registry, isColdCutover);
  const legacy =
    isColdCutover && legacyLibrary && legacyRegistry && relative(library, await realpath(legacyLibrary)) !== ''
      ? await readLibraryRegistry(legacyRegistry, true)
      : undefined;
  const lateIndexes = lateLegacyLibraryIndexes(rows ?? [], legacy ?? []);
  if (isColdCutover) {
    if (legacy) rows = reconcileLegacyLibraryCollections(rows ?? [], legacy);
  } else if (
    !cutoverComplete &&
    legacyRegistry &&
    !(await regularFile(registry)) &&
    (await regularFile(legacyRegistry))
  ) {
    await copyFile(legacyRegistry, registry, constants.COPYFILE_EXCL);
    rows = await readLibraryRegistry(registry);
  }
  const savedCollections = parseSavedLibraryCollections(rows);
  let personalDbPath: string | undefined;
  const collections = new Set([
    'world-diary',
    'domain-personal-memory',
    'domain-user-profile',
    ...savedCollections.map(({ id }) => id.replace(':', '-')),
  ]);
  for (const collection of collections) {
    const relative = 'library/' + collection;
    const personalProjection = collection === 'domain-personal-memory' && data.globalKnowledge;
    const saved = savedCollections.find(({ id }) => id.replace(':', '-') === collection);
    const refresh = saved && lateIndexes.get(saved.id);
    if (refresh && saved?.status !== 'archived') {
      const legacyIndex = await memoryDirectory(data.dataDir, relative, false);
      if (!legacyIndex) throw new Error('Rebuilt library index is missing at the cold cutover: ' + collection);
      const target = await memoryDirectory(directory, relative, true);
      const source = join(legacyIndex, 'evidence.sqlite');
      const [main, wal] = await Promise.all([regularFile(source), regularFile(source + '-wal')]);
      if (!main) throw new Error('Rebuilt library index is missing at the cold cutover: ' + collection);
      const generation = createHash('sha256')
        .update(JSON.stringify([main, wal]))
        .digest('hex')
        .slice(0, 24);
      const snapshot = await adoptLegacyDatabase(target, legacyCutoverIndex(generation), source);
      const after = await Promise.all([regularFile(source), regularFile(source + '-wal')]);
      if (!(await regularFile(snapshot)) || after[0] !== main || after[1] !== wal)
        throw new Error('Rebuilt library index changed during cold cutover: ' + collection);
      rows = rows?.map((entry) =>
        entry && typeof entry === 'object' && 'id' in entry && entry.id === saved?.id
          ? { ...entry, ...refresh, legacyIndex: generation }
          : entry,
      );
      continue;
    }
    const existing = await memoryDirectory(directory, relative, false);
    if (existing && (await regularFile(join(existing, 'evidence.sqlite')))) {
      if (personalProjection) personalDbPath = join(existing, 'evidence.sqlite');
      continue;
    }
    const configured = personalProjection ? personalProjection.personalDbPath : undefined;
    const legacy = configured ? undefined : await memoryDirectory(data.dataDir, relative, false);
    let source = configured ?? (legacy ? join(legacy, 'evidence.sqlite') : undefined);
    const archived = savedCollections.some(
      ({ id, status }) => id.replace(':', '-') === collection && status === 'archived',
    );
    if (archived && (!source || !(await regularFile(source)))) {
      const archive = await memoryDirectory(data.dataDir, 'library/archives/' + collection, false);
      if (archive) source = join(archive, 'evidence.sqlite');
    }
    // Do not materialize a collection based on metadata alone; its copied database is optional.
    if (!source && !personalProjection) continue;
    const target = await memoryDirectory(directory, relative, true);
    const owned = await adoptLegacyDatabase(target, 'evidence.sqlite', source ?? ':memory:');
    if (personalProjection) personalDbPath = owned;
  }
  if (isColdCutover) {
    if (legacy && rows) atomicWriteUtf8(registry, JSON.stringify(rows, null, 2) + '\n');
    atomicWriteUtf8(cutoverReceipt, '1\n');
  }
  const owner =
    data.projectIndex?.ownerUserId ??
    data.tasteOwnerUserId ??
    data.diaryOwnerUserId ??
    data.globalKnowledge?.ownerUserId;
  await importMemoryMarkdown(directory, data.dataDir, owner);
  if (data.projectIndex) await importMemoryMarkers(directory, data.projectIndex.docsRoot);
  if (data.tasteProjectRoot) await importPrivateTaste(directory, data.tasteProjectRoot);
  return {
    evidence,
    events,
    data: {
      ...data,
      dataDir: directory,
      eventDbPath: events,
      globalDbPath,
      tastePrivateRoot: directory,
      tasteLocalRoot: directory,
      ...(data.globalKnowledge ? { globalKnowledge: { ...data.globalKnowledge, personalDbPath } } : {}),
    },
  };
}
