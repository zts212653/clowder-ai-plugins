import assert from 'node:assert/strict';
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { writeKimiWorkspaceFile } from '../src/kimi-workspace-carrier.mjs';

function isNativeDirectoryLink(path, entry) {
  if (entry.isSymbolicLink()) return true;
  if (process.platform !== 'win32' || !entry.isDirectory()) return false;
  try {
    return relative(resolve(realpathSync.native(path)), resolve(join(realpathSync.native(dirname(path)), basename(path)))) !== '';
  } catch {
    return true;
  }
}

function removeFixtureTree(root) {
  const remaining = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    let entry;
    try {
      entry = lstatSync(path);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        try {
          if (process.platform === 'win32') rmdirSync(path);
          else unlinkSync(path);
        } catch {
          // A dangling entry already disappeared after its target was removed.
        }
        continue;
      }
      throw error;
    }
    if (isNativeDirectoryLink(path, entry)) {
      if (process.platform === 'win32') rmdirSync(path);
      else unlinkSync(path);
    } else remaining.push({ path, entry });
  }
  for (const { path, entry } of remaining) {
    if (entry.isDirectory()) removeFixtureTree(path);
    else unlinkSync(path);
  }
  rmdirSync(root);
}

test('Kimi file creation only writes the exact approved bytes in the current physical workspace', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-')));
  t.after(() => removeFixtureTree(root));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  await symlink(outside, join(workspace, 'linked'), 'junction');
  await mkdir(join(workspace, '.git'));
  await writeFile(join(workspace, 'existing.txt'), 'preserve');

  const signal = new AbortController().signal;
  const input = { path: 'qa.txt', content: '你好\r\nKimi\n' };
  const approve = t.mock.fn(async () => false);
  const effectGuard = () => ({ decision: 'allow' });
  const scope = { workspace, signal, approve, effectGuard };
  assert.equal(await writeKimiWorkspaceFile(input, scope), false);
  assert.equal(approve.mock.callCount(), 1);
  await assert.rejects(readFile(join(workspace, input.path)), { code: 'ENOENT' });

  for (const path of [
    '../outside/qa.txt', 'linked/qa.txt', 'LINKED/qa.txt', '.git/qa.txt', '.GIT/qa.txt', '.env', '.ENV',
    'existing.txt', 'qa.txt:stream', 'qa.txt::$DATA', '\\\\localhost\\share\\qa.txt',
  ]) {
    await assert.rejects(writeKimiWorkspaceFile({ ...input, path }, scope));
  }
  assert.equal(approve.mock.callCount(), 1, 'invalid effects never prompt for approval');
  assert.deepEqual(await readdir(outside), [], 'rejected workspace links must not modify the outside target');
  await assert.rejects(readFile(join(outside, 'qa.txt')), { code: 'ENOENT' });

  let approved;
  const written = await writeKimiWorkspaceFile(input, {
    ...scope,
    approve: async (entry) => {
      approved = entry;
      return true;
    },
  });
  assert.equal(written, true);
  assert.deepEqual(approved, { target: join(workspace, 'qa.txt'), content: input.content });
  assert.deepEqual(await readFile(join(workspace, input.path)), Buffer.from(input.content));
  assert.equal(await readFile(join(workspace, 'existing.txt'), 'utf8'), 'preserve');
});

test('Kimi cannot write after the current turn is canceled during approval', async (t) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-cancel-')));
  t.after(() => removeFixtureTree(workspace));
  const controller = new AbortController();
  const input = { path: 'qa.txt', content: 'fixture' };
  await assert.rejects(
    writeKimiWorkspaceFile(input, {
      workspace,
      signal: controller.signal,
      effectGuard: () => ({ decision: 'allow' }),
      approve: async () => {
        controller.abort();
        return true;
      },
    }),
    { name: 'AbortError' },
  );
  await assert.rejects(readFile(join(workspace, input.path)), { code: 'ENOENT' });
});

test('Kimi refuses writes through a parent directory junction and leaves the outside target untouched', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-parent-link-')));
  t.after(() => removeFixtureTree(root));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  await writeFile(join(outside, 'keep.txt'), 'unchanged');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(outside, join(workspace, 'nested'), linkType);
  const approve = t.mock.fn(async () => true);
  await assert.rejects(writeKimiWorkspaceFile({ path: 'nested/qa.txt', content: 'must not write' }, {
    workspace,
    signal: new AbortController().signal,
    approve,
    effectGuard: () => ({ decision: 'allow' }),
  }));
  assert.equal(approve.mock.callCount(), 0, 'rejected links must not request approval');
  assert.deepEqual(await readdir(outside), ['keep.txt']);
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'unchanged');
  await assert.rejects(readFile(join(outside, 'qa.txt')), { code: 'ENOENT' });
});

test('Kimi refuses a workspace reached through a parent directory junction', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-workspace-link-')));
  t.after(() => removeFixtureTree(root));
  const actual = join(root, 'actual');
  const workspace = join(actual, 'workspace');
  await mkdir(workspace, { recursive: true });
  const passage = join(root, 'passage');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(actual, passage, linkType);
  const approve = t.mock.fn(async () => true);
  await assert.rejects(writeKimiWorkspaceFile({ path: 'qa.txt', content: 'must not write' }, {
    workspace: join(passage, 'workspace'),
    signal: new AbortController().signal,
    approve,
    effectGuard: () => ({ decision: 'allow' }),
  }));
  assert.equal(approve.mock.callCount(), 0, 'redirected workspace must not request approval');
  await assert.rejects(readFile(join(workspace, 'qa.txt')), { code: 'ENOENT' });
});

test('Kimi revalidates the write boundary after approval and before writing', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-write-recheck-')));
  t.after(() => removeFixtureTree(root));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(workspace), mkdir(outside)]);
  const nested = join(workspace, 'nested');
  await mkdir(nested);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const approve = t.mock.fn(async () => {
    await rm(nested, { recursive: true, force: true });
    await symlink(outside, nested, linkType);
    return true;
  });
  await assert.rejects(writeKimiWorkspaceFile({ path: 'nested/qa.txt', content: 'approved' }, {
    workspace,
    signal: new AbortController().signal,
    approve,
    effectGuard: () => ({ decision: 'allow' }),
  }), /changed before write/);
  assert.equal(approve.mock.callCount(), 1);
  assert.deepEqual(await readdir(outside), []);
  await assert.rejects(readFile(join(outside, 'qa.txt')), { code: 'ENOENT' });
});
