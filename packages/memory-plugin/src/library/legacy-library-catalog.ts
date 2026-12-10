import { isAbsolute, relative } from 'node:path';
import { librarySensitivityOrder, parseSavedLibraryCollections } from './owned-library-catalog.js';

type Manifest = ReturnType<typeof parseSavedLibraryCollections>[number];

function sameOrigin(current: Manifest, legacy: Manifest) {
  return (
    isAbsolute(current.root) &&
    isAbsolute(legacy.root) &&
    relative(current.root, legacy.root) === '' &&
    (current.ownerUserId ?? null) === (legacy.ownerUserId ?? null)
  );
}

/** During the writer handover a newer completed Host rebuild can supersede a derived private copy. */
export function lateLegacyLibraryIndexes(privateRows: unknown[], legacyRows: unknown[]) {
  const owned = new Map(parseSavedLibraryCollections(privateRows).map((manifest) => [manifest.id, manifest]));
  const builtin = new Set([
    'project:cat-cafe',
    'global:methods',
    'domain:personal-memory',
    'domain:user-profile',
    'world:diary',
  ]);
  return new Map(
    parseSavedLibraryCollections(legacyRows).flatMap((legacy) => {
      const privateEntry = owned.get(legacy.id);
      if (
        !privateEntry ||
        builtin.has(legacy.id) ||
        !sameOrigin(privateEntry, legacy) ||
        privateEntry.status === 'archived' ||
        privateEntry.status === 'blocked' ||
        (legacy.status !== 'active' && legacy.status !== 'stale') ||
        typeof legacy.updatedAt !== 'string' ||
        typeof privateEntry.updatedAt !== 'string' ||
        !(Date.parse(legacy.updatedAt) > Date.parse(privateEntry.updatedAt))
      )
        return [];
      return [[legacy.id, { status: legacy.status, updatedAt: legacy.updatedAt }] as const];
    }),
  );
}

/** Admit late legacy metadata once. Only a private Owner operation may reopen or widen a copied collection. */
export function reconcileLegacyLibraryCollections(privateRows: unknown[], legacyRows: unknown[]) {
  const joined = Array.from(privateRows);
  const owned = new Map(parseSavedLibraryCollections(privateRows).map((manifest) => [manifest.id, manifest]));
  for (const { legacyIndex: _untrustedIndex, ...legacy } of parseSavedLibraryCollections(legacyRows)) {
    const current = owned.get(legacy.id);
    if (!current) {
      joined.push(legacy);
      continue;
    }
    const legacyDate = typeof legacy.updatedAt === 'string' ? Date.parse(legacy.updatedAt) : NaN;
    const ownedDate = typeof current.updatedAt === 'string' ? Date.parse(current.updatedAt) : NaN;
    const newerPrivate = Number.isFinite(ownedDate) && ownedDate > legacyDate;
    const archived = legacy.status === 'archived' && current.status !== 'archived' && !newerPrivate;
    const narrowing = librarySensitivityOrder[legacy.sensitivity] < librarySensitivityOrder[current.sensitivity];
    if (!archived && !narrowing) continue;

    const position = joined.findIndex(
      (entry) => entry && typeof entry === 'object' && 'id' in entry && entry.id === legacy.id,
    );
    joined[position] = {
      ...current,
      ...(archived || !sameOrigin(current, legacy) ? { status: 'archived' } : {}),
      ...(narrowing ? { sensitivity: legacy.sensitivity } : {}),
      ...(Number.isFinite(legacyDate) && !newerPrivate ? { updatedAt: legacy.updatedAt } : {}),
    };
  }
  return joined;
}
