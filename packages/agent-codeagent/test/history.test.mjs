import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readCodeAgentHistory, readRecentSessionIndex } from '../src/history.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codeagent-history-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const config = join(home, '.cac');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(config, { recursive: true }), mkdir(workspace)]);
  return { root, home, config, workspace };
}

const transcript = (sessionId, projectPath, prompt) => [
  JSON.stringify({ type: 'user', cwd: projectPath, sessionId, message: { content: prompt } }),
  JSON.stringify({
    type: 'assistant',
    cwd: projectPath,
    sessionId,
    message: { content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' },
  }),
].join('\n') + '\n';

test('readCodeAgentHistory lists history.jsonl entries as acp local sessions', { timeout: 30_000 }, async (t) => {
  const { home, config, workspace } = await fixture(t);
  await writeFile(
    join(config, 'history.jsonl'),
    [
      JSON.stringify({ sessionId: 'fixture-one', project: workspace, timestamp: 10, display: 'first request' }),
      JSON.stringify({ sessionId: 'fixture-one', project: workspace, timestamp: 20, display: 'second request' }),
      JSON.stringify({ sessionId: 'fixture-two', project: workspace, timestamp: 30, display: 'later request' }),
      JSON.stringify({ sessionId: 'bad id', project: workspace, timestamp: 40, display: 'invalid id' }),
    ].join('\n') + '\n',
  );
  assert.deepEqual(await readCodeAgentHistory({ hostHome: home, workspace, localSession: { limit: 10 } }), {
    sessions: [
      {
        sessionId: 'fixture-two',
        clientId: 'acp',
        projectPath: workspace,
        firstPrompt: 'later request',
        recentPrompt: 'later request',
        lastActivityAt: 30,
        turnCount: null,
      },
      {
        sessionId: 'fixture-one',
        clientId: 'acp',
        projectPath: workspace,
        firstPrompt: 'first request',
        recentPrompt: 'second request',
        lastActivityAt: 20,
        turnCount: null,
      },
    ],
    limited: false,
  });
});

test('readCodeAgentHistory reports a limited index when fewer sessions fit', { timeout: 30_000 }, async (t) => {
  const { home, config, workspace } = await fixture(t);
  await writeFile(
    join(config, 'history.jsonl'),
    [10, 20, 30]
      .map((timestamp, index) =>
        JSON.stringify({ sessionId: `fixture-${index}`, project: workspace, timestamp, display: `request ${index}` }),
      )
      .join('\n') + '\n',
  );
  const listed = await readCodeAgentHistory({ hostHome: home, workspace, localSession: { limit: 2 } });
  assert.equal(listed.sessions.length, 2);
  assert.equal(listed.limited, true);
  assert.deepEqual(listed.sessions.map((session) => session.sessionId), ['fixture-2', 'fixture-1']);
});

test('readCodeAgentHistory falls back to projects/*/*.jsonl when the index is absent', { timeout: 30_000 }, async (t) => {
  const { home, config, workspace } = await fixture(t);
  const directory = join(config, 'projects', 'fixture-project');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'fixture-fallback.jsonl'), transcript('fixture-fallback', workspace, 'fallback prompt'));

  const listed = await readRecentSessionIndex(10, config);
  assert.equal(listed.limited, false);
  assert.equal(listed.sessions.length, 1);
  const [session] = listed.sessions;
  assert.equal(session.sessionId, 'fixture-fallback');
  assert.equal(session.clientId, 'acp');
  assert.equal(session.projectPath, workspace);
  assert.equal(session.firstPrompt, 'fallback prompt');
  assert.equal(session.turnCount, 1);
  assert.ok(session.lastActivityAt > 0);
});

test('readCodeAgentHistory inspects a transcript and reports its relative history file', { timeout: 30_000 }, async (t) => {
  const { home, config, workspace } = await fixture(t);
  const directory = join(config, 'projects', 'fixture-project');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'fixture-inspect.jsonl'),
    transcript('fixture-inspect', workspace, 'inspect prompt'),
  );
  const inspected = await readCodeAgentHistory({
    hostHome: home,
    workspace,
    localSession: { sessionId: 'fixture-inspect', workspace },
  });
  assert.equal(inspected.sessionId, 'fixture-inspect');
  assert.equal(inspected.clientId, 'acp');
  assert.equal(inspected.projectPath, workspace);
  assert.equal(inspected.firstPrompt, 'inspect prompt');
  assert.equal(inspected.historyFile, 'projects/fixture-project/fixture-inspect.jsonl');
});

test('readCodeAgentHistory rejects unsafe session identifiers and missing transcripts', { timeout: 30_000 }, async (t) => {
  const { home, workspace } = await fixture(t);
  await assert.rejects(
    readCodeAgentHistory({ hostHome: home, workspace, localSession: { sessionId: '../escape', workspace } }),
    /unavailable/,
  );
  await assert.rejects(
    readCodeAgentHistory({ hostHome: home, workspace, localSession: { sessionId: 'fixture-absent', workspace } }),
    /transcript is unavailable/,
  );
});

test('readCodeAgentHistory rejects symlinked transcript paths', { timeout: 30_000 }, async (t) => {
  const { root, home, config, workspace } = await fixture(t);
  const outside = join(root, 'outside.jsonl');
  await writeFile(outside, transcript('fixture-symlink', workspace, 'outside prompt'));
  const directory = join(config, 'projects', 'fixture-project');
  await mkdir(directory, { recursive: true });
  const link = join(directory, 'fixture-symlink.jsonl');
  try {
    await symlink(outside, link, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'UNKNOWN'].includes(error.code)) {
      t.diagnostic('symlinks are unavailable on this platform; skipping link escape check');
      return;
    }
    throw error;
  }
  await assert.rejects(
    readCodeAgentHistory({ hostHome: home, workspace, localSession: { sessionId: 'fixture-symlink', workspace } }),
    /transcript is unavailable/,
  );
});

test('readCodeAgentHistory degrades to an empty list when the config directory is absent', { timeout: 30_000 }, async (t) => {
  const { root, workspace } = await fixture(t);
  const home = join(root, 'absent-home');
  assert.deepEqual(await readCodeAgentHistory({ hostHome: home, workspace, localSession: { limit: 10 } }), {
    sessions: [],
    limited: false,
  });
  await assert.rejects(
    readCodeAgentHistory({ hostHome: home, workspace, localSession: { sessionId: 'fixture-absent', workspace } }),
    /unavailable/,
  );
  await assert.rejects(readRecentSessionIndex(0, join(root, 'absent-home', '.cac')), /Invalid recent-session limit/);
});
