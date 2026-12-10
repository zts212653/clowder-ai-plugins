import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TasteMemoryLifecycleStore } from './TasteMemoryLifecycleStore.js';
import { TasteMemoryReader } from './TasteMemoryReader.js';
import { tasteMemoryId } from './taste-memory-identity.js';
import { resolveCanonicalTasteRoot, type TasteRepository } from './TasteRepository.js';

/** Pin the published tree and read private files from their separate root. */
async function browseReader(
  repository: TasteRepository,
  owner: string,
  privateAccess: boolean,
  lifecycle?: Pick<TasteMemoryLifecycleStore, 'isReadable'>,
) {
  const snapshot = await repository.publishedSnapshot?.();
  const root = snapshot === undefined ? await resolveCanonicalTasteRoot(repository) : undefined;
  const privateRoot = repository.privateRoot?.() ?? root;
  const reader = new TasteMemoryReader(
    {
      canonicalRoot: () => root ?? repository.canonicalRoot(),
      privateRoot: () => privateRoot,
      approvalLockKey: () => 'read-only',
      ...(snapshot !== undefined ? { publishedSnapshot: async () => snapshot } : {}),
    },
    owner,
    { lifecycle },
  );
  const paths = snapshot ? await snapshot.list() : [];
  for (const [base, directory] of [
    [root, 'docs/taste/vignettes'],
    [privateAccess ? privateRoot : undefined, 'private/taste'],
  ] as const) {
    if (!base) continue;
    try {
      paths.push(...(await readdir(join(base, directory))).sort().map((name) => `${directory}/${name}`));
    } catch (error) {
      if (directory !== 'private/taste' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { paths: paths.filter((path) => path.endsWith('.md')), reader, snapshot };
}

export async function visibleTasteMemories(
  repository: TasteRepository,
  owner: string,
  privateAccess: boolean,
  lifecycle?: Pick<TasteMemoryLifecycleStore, 'isReadable'>,
  includeRetired = true,
) {
  const { paths, reader, snapshot } = await browseReader(repository, owner, privateAccess, lifecycle);
  await snapshot?.prefetch?.(paths);
  const memories = [];
  for (const sourcePath of paths) {
    const memory = await reader.read({ ownerUserId: owner, sourcePath, includeRetired });
    if (memory) memories.push(memory);
  }
  return memories.sort(
    (a, b) => b.payload.when.localeCompare(a.payload.when) || a.sourcePath.localeCompare(b.sourcePath),
  );
}

export async function readTasteMemoryById(
  repository: TasteRepository,
  owner: string,
  privateAccess: boolean,
  memoryId: string,
  lifecycle?: Pick<TasteMemoryLifecycleStore, 'isReadable'>,
) {
  const { paths, reader } = await browseReader(repository, owner, privateAccess, lifecycle);
  const sourcePath = paths.find((path) => tasteMemoryId(path) === memoryId);
  return sourcePath ? reader.read({ ownerUserId: owner, sourcePath, includeRetired: true }) : null;
}
