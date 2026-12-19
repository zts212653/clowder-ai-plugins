import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareAgyAccountDataView } from '../src/native-cli/agy-account-data-view.ts';
import { createWin32PrivateDirectory } from '../src/native-cli/native-file-security.ts';
import { isNativeLink } from '../src/native-cli/path-links.ts';

function removeLinkEntry(path) {
  try {
    unlinkSync(path);
    return;
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (!['EPERM', 'EACCES', 'EISDIR', 'ENOTDIR'].includes(error?.code)) throw error;
  }
  try {
    rmdirSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function removeFixtureTree(path) {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    removeLinkEntry(path);
    return;
  }
  if (entry.isSymbolicLink()) {
    removeLinkEntry(path);
    return;
  }
  if (entry.isDirectory()) {
    if (isNativeLink(path, entry)) {
      removeLinkEntry(path);
      return;
    }
    for (const name of readdirSync(path)) removeFixtureTree(join(path, name));
    rmdirSync(path);
    return;
  }
  unlinkSync(path);
}

function privateDirectory(path) {
  if (process.platform === 'win32') createWin32PrivateDirectory(path);
  else mkdirSync(path, { mode: 0o700 });
}

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-account-view-')));
  t.after(() => removeFixtureTree(base));
  const profileHome = join(base, 'profile');
  const credentialHome = join(base, 'account');
  mkdirSync(profileHome);
  for (const directory of [credentialHome, join(credentialHome, '.gemini'), join(credentialHome, '.gemini', 'antigravity-cli')]) {
    privateDirectory(directory);
  }
  return { base, profileHome, credentialHome };
}

test('second account-view preparation keeps an empty existing file alias verified', (t) => {
  const f = fixture(t);
  const view = prepareAgyAccountDataView(f.profileHome, f.credentialHome);
  const canonicalFile = join(f.profileHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  writeFileSync(canonicalFile, '');
  assert.equal(statSync(canonicalFile).size, 0);

  assert.equal(prepareAgyAccountDataView(f.profileHome, f.credentialHome), view);
  const viewFile = join(view, 'conversation_summaries.db');
  const targetStat = statSync(canonicalFile, { bigint: true });
  const viewStat = statSync(viewFile, { bigint: true });
  assert.equal(targetStat.size, 0n);
  assert.deepEqual([viewStat.dev, viewStat.ino], [targetStat.dev, targetStat.ino]);
  assert.equal(readFileSync(viewFile, 'utf8'), '');
});

test('second account-view preparation rejects a wrong existing target without replacing it', (t) => {
  const f = fixture(t);
  const view = prepareAgyAccountDataView(f.profileHome, f.credentialHome);
  const data = join(f.profileHome, '.gemini', 'antigravity-cli');
  const brain = join(view, 'brain');
  const wrongTarget = join(data, 'wrong-brain-target');
  mkdirSync(wrongTarget, { mode: 0o700 });
  writeFileSync(join(wrongTarget, 'keep.txt'), 'keep');
  removeLinkEntry(brain);
  symlinkSync(wrongTarget, brain, process.platform === 'win32' ? 'junction' : 'dir');

  assert.throws(
    () => prepareAgyAccountDataView(f.profileHome, f.credentialHome),
    /agy_account_view_link_changed/,
  );
  assert.equal(readFileSync(join(wrongTarget, 'keep.txt'), 'utf8'), 'keep');
  assert.ok(lstatSync(brain, { throwIfNoEntry: false }));
  assert.equal(realpathSync.native(brain), realpathSync.native(wrongTarget));

  if (process.platform !== 'win32') {
    const f2 = fixture(t);
    const view2 = prepareAgyAccountDataView(f2.profileHome, f2.credentialHome);
    const data2 = join(f2.profileHome, '.gemini', 'antigravity-cli');
    const outside = join(f2.base, 'outside');
    mkdirSync(join(outside, 'inner'), { recursive: true, mode: 0o700 });
    mkdirSync(join(outside, 'brain'), { mode: 0o700 });
    writeFileSync(join(outside, 'brain', 'keep.txt'), 'keep');
    const foo = join(data2, 'foo');
    symlinkSync(join(outside, 'inner'), foo, 'dir');
    const redirect = join(view2, 'brain');
    removeLinkEntry(redirect);
    // Lexical normalization of this raw target equals data2/brain, but real
    // dereference resolves outside/brain because foo is an intermediate link.
    symlinkSync(`${join(data2, 'foo')}/../brain`, redirect, 'dir');
    assert.throws(
      () => prepareAgyAccountDataView(f2.profileHome, f2.credentialHome),
      /agy_account_view_link_changed/,
    );
    assert.equal(readFileSync(join(outside, 'brain', 'keep.txt'), 'utf8'), 'keep');
    assert.equal(realpathSync.native(redirect), realpathSync.native(join(outside, 'brain')));
  }
});
