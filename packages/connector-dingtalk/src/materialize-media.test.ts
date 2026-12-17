import assert from 'node:assert/strict';
import { access, lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';

import { materializeMedia } from './materialize-media.js';

// node --test runs each file in its own process against the shared system
// tmpdir, so a concurrently executing sendMedia in another test file can
// legitimately hold a clowder-dingtalk-outbound-* directory for the duration
// of its upload; those disappear on their own. Poll briefly: only a genuine
// leak (a directory that is never cleaned up) survives the grace window.
async function leftoverOutboundDirs(before: Set<string>): Promise<string[]> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const after = (await readdir(tmpdir())).filter(name => name.startsWith('clowder-dingtalk-outbound-'));
    const leftover = after.filter(name => !before.has(name));
    if (leftover.length === 0 || Date.now() >= deadline) return leftover;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function* chunks(): AsyncGenerator<Uint8Array> {
  yield Buffer.from('first-');
  yield Buffer.from('second');
}

async function assertMaterializedFile(filePath: string, expectedName: string): Promise<string> {
  const directory = dirname(filePath);
  const directoryName = basename(directory);
  const resolvedTmpdir = resolve(tmpdir());
  const resolvedDirectory = resolve(directory);
  const resolvedFile = resolve(filePath);

  assert.equal(basename(filePath), expectedName);
  assert.equal(directoryName.startsWith('clowder-dingtalk-outbound-'), true);
  assert.equal(relative(resolvedTmpdir, resolvedDirectory), directoryName);
  assert.equal(relative(resolvedTmpdir, resolvedFile), join(directoryName, expectedName));
  assert.equal(dirname(resolvedDirectory), resolvedTmpdir);
  assert.equal(dirname(resolvedFile), resolvedDirectory);
  assert.equal(resolvedFile, join(resolvedDirectory, expectedName));
  return directory;
}

async function assertWindowsPrivateFile(filePath: string, expectedName: string): Promise<void> {
  const directory = dirname(filePath);
  const directoryStats = await lstat(directory);
  assert.equal(directoryStats.isDirectory(), true);
  assert.equal(directoryStats.isSymbolicLink(), false);
  const fileStats = await lstat(filePath);
  assert.equal(fileStats.isFile(), true);
  assert.equal(fileStats.isSymbolicLink(), false);
  const canonicalDirectory = await realpath(directory);
  assert.equal(dirname(canonicalDirectory), await realpath(tmpdir()));
  assert.equal(await realpath(filePath), join(canonicalDirectory, expectedName));
}

test('materializeMedia streams into a private file and removes its directory', async () => {
  const materialized = await materializeMedia(chunks(), '../voice.opus', 12);
  assert.equal(await readFile(materialized.path, 'utf8'), 'first-second');
  const materializedDir = await assertMaterializedFile(materialized.path, 'voice.opus');
  if (process.platform === 'win32') {
    // Windows does not apply POSIX mode bits to NTFS files. Assert the actual
    // filesystem contract instead (types, no reparse point/symlink, canonical
    // temp parent, readable content, and cleanup); this is not a claim about
    // full NTFS ACL/permission enforcement.
    await assertWindowsPrivateFile(materialized.path, 'voice.opus');
  } else {
    assert.equal((await stat(dirname(materialized.path))).mode & 0o777, 0o700);
    assert.equal((await stat(materialized.path)).mode & 0o777, 0o600);
  }
  await materialized.cleanup();
  await assert.rejects(access(materialized.path));
  await assert.rejects(access(materializedDir));
  await assert.rejects(lstat(materialized.path));
  await assert.rejects(lstat(materializedDir));

  const parentAlias = await materializeMedia(chunks(), '..', 12);
  assert.equal(await readFile(parentAlias.path, 'utf8'), 'first-second');
  const parentAliasDir = await assertMaterializedFile(parentAlias.path, 'media.bin');
  assert.notEqual(parentAliasDir, materializedDir);
  if (process.platform === 'win32') await assertWindowsPrivateFile(parentAlias.path, 'media.bin');
  await parentAlias.cleanup();
  await assert.rejects(access(parentAlias.path));
  await assert.rejects(access(parentAliasDir));
  await assert.rejects(lstat(parentAlias.path));
  await assert.rejects(lstat(parentAliasDir));
});

test('materializeMedia stops at the platform limit and removes the partial file', async () => {
  const before = new Set((await readdir(tmpdir())).filter(name => name.startsWith('clowder-dingtalk-outbound-')));
  await assert.rejects(materializeMedia(chunks(), 'too-large.bin', 11), /platform limit/);
  assert.deepEqual(await leftoverOutboundDirs(before), []);
});
