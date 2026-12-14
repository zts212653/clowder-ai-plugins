import assert from 'node:assert/strict';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename } from 'node:path';
import test from 'node:test';

import { materializeMedia } from './materialize-media.js';

// node --test runs each file in its own process against the shared system
// tmpdir, so a concurrently executing sendMedia in another test file can
// legitimately hold a clowder-feishu-outbound-* directory for the duration
// of its upload; those disappear on their own. Poll briefly: only a genuine
// leak (a directory that is never cleaned up) survives the grace window.
async function leftoverOutboundDirs(before: Set<string>): Promise<string[]> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const after = (await readdir(tmpdir())).filter(name => name.startsWith('clowder-feishu-outbound-'));
    const leftover = after.filter(name => !before.has(name));
    if (leftover.length === 0 || Date.now() >= deadline) return leftover;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function* chunks(): AsyncGenerator<Uint8Array> {
  yield Buffer.from('first-');
  yield Buffer.from('second');
}

test('materializeMedia streams into a private file and removes its directory', async () => {
  const materialized = await materializeMedia(chunks(), '../voice.opus', 12);
  assert.equal(await readFile(materialized.path, 'utf8'), 'first-second');
  assert.equal(basename(materialized.path), 'voice.opus');
  const materializedDir = dirname(materialized.path);
  // Windows does not enforce POSIX mode bits on these files; only assert the
  // private modes on platforms where the permission bits are meaningful.
  if (process.platform !== 'win32') {
    assert.equal((await stat(materializedDir)).mode & 0o777, 0o700);
    assert.equal((await stat(materialized.path)).mode & 0o777, 0o600);
  }
  await materialized.cleanup();
  await assert.rejects(access(materialized.path));

  const parentAlias = await materializeMedia(chunks(), '..', 12);
  assert.equal(basename(parentAlias.path), 'media.bin');
  assert.equal(await readFile(parentAlias.path, 'utf8'), 'first-second');
  await parentAlias.cleanup();
});

test('materializeMedia stops at the platform limit and removes the partial file', async () => {
  const before = new Set((await readdir(tmpdir())).filter(name => name.startsWith('clowder-feishu-outbound-')));
  await assert.rejects(materializeMedia(chunks(), 'too-large.bin', 11), /platform limit/);
  assert.deepEqual(await leftoverOutboundDirs(before), []);
});
