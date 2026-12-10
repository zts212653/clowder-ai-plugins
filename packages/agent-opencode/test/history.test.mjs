import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readOpenCodeHistory } from '../src/history.mjs';
import { hasOpenCodeSessionProcess } from '../src/history-writer.mjs';

test('history uses the signed helper input, preserves its database, and rejects sibling sources', async () => {
  await using fixture = await mkdtempDisposable(join(await realpath(tmpdir()), 'opencode-history-'));
  const root = fixture.path;
  const make = async (home, id) => {
    const file = join(home, 'opencode', 'opencode.db');
    await mkdir(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT, time_updated INT, time_archived INT, parent_id TEXT, time_busy INT, time_idle INT)');
    const insert = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, ?, ?, NULL)');
    insert.run(id, root, 1, null, null);
    insert.run('ses_child', root, 5, id, null);
    const now = Date.now();
    insert.run('ses_busy', root, now, null, now);
    db.close();
    return file;
  };
  const bound = join(root, 'bound');
  const ambient = join(root, 'ambient');
  const database = await make(bound, 'ses_bound');
  await make(ambient, 'ses_ambient');
  const before = await readFile(database);
  const input = { nativeEnvironment: { CAT_CAFE_OPENCODE_DATA_HOME: bound, XDG_DATA_HOME: ambient } };
  const { sessions } = await readOpenCodeHistory({ ...input, localSession: { limit: 3 } });
  assert.deepEqual(sessions.map(({ sessionId }) => sessionId), ['ses_busy', 'ses_bound']);
  assert.equal((await readOpenCodeHistory({ ...input, localSession: { sessionId: 'ses_bound' } })).projectPath, root);
  assert.deepEqual(await readOpenCodeHistory({ ...input, localSession: { sessionId: 'ses_busy' } }), { blocked: 'SESSION_ACTIVE_WRITER' });
  assert.deepEqual(await readOpenCodeHistory({ ...input, localSession: { sessionId: 'ses_child' } }), { blocked: 'SESSION_NOT_TOP_LEVEL' });
  await assert.rejects(readOpenCodeHistory({ ...input, localSession: { sessionId: 'ses_ambient' } }), /unavailable/);
  await assert.rejects(readOpenCodeHistory({ nativeEnvironment: { ...input.nativeEnvironment, CAT_CAFE_OPENCODE_DATA_HOME: null }, localSession: { limit: 3 } }), /unavailable/);
  assert.deepEqual(await readFile(database), before);
});

test('active writer flags apply to the exact OpenCode native session', () => {
  assert.equal(hasOpenCodeSessionProcess('/bin/opencode run --session ses_exact prompt', 'ses_exact'), true);
  assert.equal(hasOpenCodeSessionProcess('/bin/opencode run --session=ses_exact prompt', 'ses_exact'), true);
  assert.equal(hasOpenCodeSessionProcess('/bin/opencode run -s ses_exact prompt', 'ses_exact'), true);
  assert.equal(hasOpenCodeSessionProcess('/bin/opencode run --session ses_exactOther prompt', 'ses_exact'), false);
  assert.equal(hasOpenCodeSessionProcess('/bin/codex run --session ses_exact prompt', 'ses_exact'), false);
});



test('a Host-admitted DB override precedes XDG and alternate database names retain their order', async () => {
  await using fixture = await mkdtempDisposable(join(await realpath(tmpdir()), 'opencode-history-candidates-'));
  const { resolveOpenCodeHistoryPath } = await import('../src/history-paths.mjs');
  const xdg = join(fixture.path, 'data');
  const directory = join(xdg, 'opencode');
  await mkdir(directory, { recursive: true });
  const beta = join(directory, 'opencode-beta.db');
  const override = join(directory, 'custom.db');
  const { writeFile } = await import('node:fs/promises');
  await Promise.all([writeFile(beta, 'fixture'), writeFile(override, 'fixture')]);
  assert.equal(resolveOpenCodeHistoryPath({ nativeEnvironment: { XDG_DATA_HOME: xdg, OPENCODE_DB: override } }), override);
  assert.equal(resolveOpenCodeHistoryPath({ nativeEnvironment: { XDG_DATA_HOME: xdg } }), beta);
  assert.throws(() => resolveOpenCodeHistoryPath({ nativeEnvironment: { XDG_DATA_HOME: xdg, CAT_CAFE_OPENCODE_DATA_HOME: 'relative' } }), /unavailable/);
});
