import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  canonicalNativePath,
  classifyNativeEntry,
  isNativeLink,
  nativeLinkTarget,
  removeNativeLink,
} from '../src/native-cli/path-links.ts';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function cleanup(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) {
    try {
      rmdirSync(path);
    } catch {
      try {
        unlinkSync(path);
      } catch {
        // The entry is already gone.
      }
    }
    return;
  }
  if (entry.isSymbolicLink()) {
    try {
      unlinkSync(path);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      if (process.platform !== 'win32') throw error;
      rmdirSync(path);
    }
    return;
  }
  if (entry.isDirectory()) {
    if (isNativeLink(path, entry)) {
      try {
        rmdirSync(path);
      } catch {
        unlinkSync(path);
      }
      return;
    }
    for (const name of readdirSync(path)) cleanup(join(path, name));
    rmdirSync(path);
    return;
  }
  unlinkSync(path);
}

function tempRoot(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-links-')));
  t.after(() => cleanup(root));
  return root;
}

function directory(root, name) {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

test('refuses to remove an ordinary directory and preserves its contents', (t) => {
  const root = tempRoot(t);
  const path = directory(root, 'ordinary');
  writeFileSync(join(path, 'marker.txt'), 'keep');
  assert.equal(isNativeLink(path), false);
  assert.throws(() => removeNativeLink(path), /Refusing to remove a non-link path/);
  assert.ok(lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
  assert.equal(readFileSync(join(path, 'marker.txt'), 'utf8'), 'keep');
});

test('refuses to remove a broken link whose target cannot be confirmed', (t) => {
  const root = tempRoot(t);
  const target = directory(root, 'removed-target');
  const link = join(root, 'dangling');
  symlinkSync(target, link, linkType);
  const entry = lstatSync(link);
  rmdirSync(target);
  assert.equal(classifyNativeEntry(link, entry).kind, 'unsafe');
  assert.equal(isNativeLink(link, entry), true, 'unconfirmed links stay rejected by security checks');
  assert.throws(() => nativeLinkTarget(link, entry), /not a confirmed link/);
  const current = lstatSync(link, { throwIfNoEntry: false });
  if (current) {
    assert.equal(isNativeLink(link, current), true, 'broken links stay rejected by security checks');
    assert.throws(() => removeNativeLink(link), /unconfirmed target/);
  } else {
    // Some Windows Node builds let lstat report ENOENT for a dangling junction; removal
    // must still be a no-op and must not delete the reparse point or any target.
    assert.doesNotThrow(() => removeNativeLink(link));
  }
  assert.ok(readdirSync(root).includes('dangling'), 'broken link remains on disk and is not silently removed');
});

test('refuses to remove a link whose confirmed target differs from the expected target', (t) => {
  const root = tempRoot(t);
  const target = directory(root, 'target');
  const unrelated = directory(root, 'unrelated');
  writeFileSync(join(target, 'marker.txt'), 'keep');
  writeFileSync(join(unrelated, 'other.txt'), 'other');
  const link = join(root, 'alias');
  symlinkSync(target, link, linkType);
  assert.throws(() => removeNativeLink(link, unrelated), /unexpected target/);
  const current = lstatSync(link, { throwIfNoEntry: false });
  assert.ok(current);
  assert.equal(isNativeLink(link, current), true);
  assert.equal(canonicalNativePath(link), canonicalNativePath(target));
  assert.equal(readFileSync(join(target, 'marker.txt'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(unrelated, 'other.txt'), 'utf8'), 'other');
});

test('removes a verified Windows junction or POSIX directory link without deleting its target', (t) => {
  const root = tempRoot(t);
  const target = directory(root, 'unrelated-target');
  writeFileSync(join(target, 'keep.txt'), 'keep');
  const link = join(root, 'alias');
  symlinkSync(target, link, linkType);
  const entry = lstatSync(link);
  assert.equal(classifyNativeEntry(link, entry).kind, 'link');
  assert.equal(isNativeLink(link, entry), true);
  assert.equal(canonicalNativePath(link), canonicalNativePath(target));
  removeNativeLink(link, target);
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');
});
