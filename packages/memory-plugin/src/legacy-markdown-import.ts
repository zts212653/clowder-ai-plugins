import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { profileUserRelativePath } from './profile/profile-contract.js';
import { validTasteSourcePath } from './taste/taste-memory-identity.js';
import { FileTasteRepository } from './taste/TasteRepository.js';

function entryAt(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

/** Traverse only installation-defined directories, without following links. */
export function memoryDirectory(root: string, relative: string, create: true): Promise<string>;
export function memoryDirectory(root: string, relative: string, create: false): Promise<string | undefined>;
export async function memoryDirectory(root: string, relative: string, create: boolean) {
  let directory = root;
  for (const part of relative.split('/')) {
    directory = join(directory, part);
    const entry = await entryAt(directory);
    if (!entry) {
      if (!create) return undefined;
      await mkdir(directory);
    } else if (!entry.isDirectory()) {
      throw new Error('Invalid Memory data directory: ' + part);
    }
  }
  return directory;
}

async function copyLegacyFile(source: string, destination: string, name: string) {
  const input = join(source, name);
  if ((await entryAt(input))?.isFile()) await copyFile(input, join(destination, name), constants.COPYFILE_EXCL);
}

async function importTree(owned: string, copy: (destination: string) => Promise<void>) {
  const existing = await entryAt(owned);
  if (existing) {
    if (!existing.isDirectory()) throw new Error('Invalid private Memory directory');
    return;
  }
  const stage = await mkdtemp(join(dirname(owned), '.memory-import-'));
  try {
    await copy(stage);
    await rename(stage, owned);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function importMemoryMarkdown(directory: string, legacyDataDir: string, ownerUserId: string | undefined) {
  if (ownerUserId) {
    const profile = profileUserRelativePath(ownerUserId);
    await memoryDirectory(directory, 'profiles', true);
    await importTree(join(directory, profile), async (destination) => {
      const source = await memoryDirectory(legacyDataDir, profile, false);
      if (!source) return;
      await copyLegacyFile(source, destination, 'capsule.md');
      await copyLegacyFile(source, destination, 'operator-capsule.md');
      const corpus = await memoryDirectory(source, 'corpus', false);
      if (corpus) {
        const target = await memoryDirectory(destination, 'corpus', true);
        await copyLegacyFile(corpus, target, 'shared-facts.md');
      }
      const relationship = await memoryDirectory(source, 'relationship', false);
      if (relationship) {
        const target = await memoryDirectory(destination, 'relationship', true);
        for (const { name } of await readdir(relationship, { withFileTypes: true })) {
          if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}-primer\.md$/.test(name)) {
            await copyLegacyFile(relationship, target, name);
          }
        }
      }
    });
  }
  const truths = 'distilled-truths';
  await importTree(join(directory, truths), async (destination) => {
    const source = await memoryDirectory(legacyDataDir, truths, false);
    if (!source) return;
    for (const { name } of await readdir(source, { withFileTypes: true })) {
      if (name.endsWith('.md')) await copyLegacyFile(source, destination, name);
    }
  });
}

export async function importMemoryMarkers(directory: string, docsRoot: string) {
  await importTree(join(directory, 'markers'), async (destination) => {
    const source = await memoryDirectory(docsRoot, 'markers', false);
    if (!source) return;
    for (const { name } of await readdir(source, { withFileTypes: true })) {
      if (/^[a-z0-9-]+\.yaml$/i.test(name)) await copyLegacyFile(source, destination, name);
    }
  });
}

export async function importPrivateTaste(directory: string, projectRoot: string) {
  await memoryDirectory(directory, 'private', true);
  await importTree(join(directory, 'private', 'taste'), async (destination) => {
    const legacyRoot = await new FileTasteRepository(projectRoot).canonicalRootAsync().catch(() => projectRoot);
    const source = await memoryDirectory(legacyRoot, 'private/taste', false);
    if (!source) return;
    for (const { name } of await readdir(source, { withFileTypes: true })) {
      if (validTasteSourcePath('private/taste/' + name)) await copyLegacyFile(source, destination, name);
    }
    const tombstones = await memoryDirectory(source, '.tombstones', false);
    if (tombstones) {
      const target = await memoryDirectory(destination, '.tombstones', true);
      for (const { name } of await readdir(tombstones, { withFileTypes: true })) {
        if (/^[a-f0-9]{64}\.json$/.test(name)) await copyLegacyFile(tombstones, target, name);
      }
    }
  });
}
