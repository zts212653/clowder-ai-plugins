import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TasteMemoryLifecycleStore } from './TasteMemoryLifecycleStore.js';
import { TasteMemoryReader } from './TasteMemoryReader.js';
import { tasteMemoryId } from './taste-memory-identity.js';
import {
  hasLocalTasteTombstone,
  listLocalTasteDirectory,
  resolveTasteReadRoots,
} from './taste-local-storage.js';
import type { TasteRepository } from './TasteRepository.js';

/** Pin the published tree and read installation-local public/private files from their own roots. */
async function browseReader(
  repository: TasteRepository,
  owner: string,
  privateAccess: boolean,
  lifecycle?: Pick<TasteMemoryLifecycleStore, 'isReadable'>,
) {
  const { localPublicRoot, privateRoot, canonicalRoot, published } = await resolveTasteReadRoots(repository);
  const snapshot = published;
  // Never expose uncommitted working-tree docs/taste/vignettes when a repository supports publishedSnapshot.
  const directPublicRoot = snapshot === undefined && !localPublicRoot ? canonicalRoot : undefined;
  const reader = new TasteMemoryReader(
    {
      canonicalRoot: () => directPublicRoot ?? canonicalRoot ?? repository.canonicalRoot(),
      privateRoot: () => privateRoot,
      localPublicRoot: () => localPublicRoot,
      approvalLockKey: () => 'read-only',
      ...(snapshot !== undefined ? { publishedSnapshot: async () => snapshot } : {}),
    },
    owner,
    { lifecycle },
  );
  const pathSet = new Set<string>();
  if (localPublicRoot) {
    for (const path of await listLocalTasteDirectory(localPublicRoot, 'docs/taste/vignettes')) {
      pathSet.add(path);
    }
  }
  if (snapshot) {
    for (const path of await snapshot.list()) {
      if (pathSet.has(path)) continue;
      if (localPublicRoot && (await hasLocalTasteTombstone(localPublicRoot, path))) continue;
      pathSet.add(path);
    }
  }
  if (directPublicRoot) {
    for (const name of (await readdir(join(directPublicRoot, 'docs/taste/vignettes'))).sort()) {
      pathSet.add(`docs/taste/vignettes/${name}`);
    }
  }
  if (privateAccess && privateRoot) {
    for (const path of await listLocalTasteDirectory(privateRoot, 'private/taste')) {
      pathSet.add(path);
    }
  }
  return { paths: [...pathSet].filter((path) => path.endsWith('.md')), reader, snapshot };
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
