import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sdkTranscriptPath } from '../../src/sdk/native-profile-session.mjs';
import { readClaudeRecentSessionIndex } from '../../src/sdk/history.mjs';
import { nativeId } from './adapter-fixture.mjs';
import { startBundledClaudeSdk } from './bundled-adapter.mjs';

test('the signed history plan reads the selected root and only exposes an exact idle history record', { timeout: 25_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-history-plan-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const workspace = join(root, 'workspace');
  const transcript = sdkTranscriptPath(profile, workspace, nativeId);
  await mkdir(workspace);
  await mkdir(dirname(transcript), { recursive: true });

  const timestamp = Date.now();
  await writeFile(join(profile, 'history.jsonl'), [
    { sessionId: nativeId, project: workspace, timestamp, display: 'hello from a saved session' },
    { sessionId: '7455a4e1-bfc5-470c-af03-076488f228cc', project: workspace, timestamp, display: 'Identity:\nInternal role' },
  ].map((value) => JSON.stringify(value)).join('\n') + '\n');
  await writeFile(transcript, JSON.stringify({
    type: 'user', cwd: workspace, sessionId: nativeId, uuid: '1265dee3-0f88-47c4-a970-ded971c6001a',
    timestamp: new Date(timestamp).toISOString(), isSidechain: false, parentUuid: null,
    message: { role: 'user', content: 'hello from a saved session' },
  }) + '\n');

  const { actions, stop } = await startBundledClaudeSdk();
  t.after(stop);
  const entry = fileURLToPath(new URL('../../dist/sdk-helper.mjs', import.meta.url));
  let launch = 0;
  const context = {
    signal: AbortSignal.timeout(20_000),
    nativeRuntime: {
      async openProcess({ hostSessionId, planId }, signal) {
        assert.ok(['history-list', 'history-inspect'].includes(planId));
        const localSession = planId === 'history-list' ? { limit: 2 } : { sessionId: hostSessionId };
        const path = join(root, 'query-' + launch++ + '.json');
        await writeFile(path, JSON.stringify({
          localSession, hostHome: root, nativeEnvironment: { CLAUDE_CONFIG_DIR: profile },
        }));
        const child = spawn(process.execPath, [entry, 'history'], {
          cwd: root, windowsHide: true, signal,
          env: { SystemRoot: process.env.SystemRoot, AGENT_ADAPTER_INPUT_FILE: path },
        });
        const exit = once(child, 'close');
        void exit.catch(() => {});
        return {
          stdout: child.stdout,
          async endInput() { child.stdin.end(); },
          exit: (async function* () { const [code, signal] = await exit; yield { code, signal }; })(),
          async terminate() { child.stdin.end(); await exit; },
        };
      },
    },
  };
  const metadata = { clientId: 'anthropic', sessionId: nativeId, projectPath: workspace, turnCount: null };
  const recent = await actions.listLocalSessions({ limit: 2, sessionId: 'history-request' }, context);
  assert.deepEqual(recent, { sessions: [{
    ...metadata, lastActivityAt: timestamp, firstPrompt: 'hello from a saved session',
    recentPrompt: 'hello from a saved session',
  }], limited: false });
  if (process.platform === 'win32') {
    const inspected = await actions.inspectLocalSession({ sessionId: nativeId }, context);
    assert.equal(inspected.sessionId, nativeId);
    assert.equal(inspected.projectPath, workspace);
    assert.match(inspected.historyFile, /^projects\/.+\.jsonl$/);
    const writer = await open(transcript, 'r+');
    try {
      assert.deepEqual(await actions.inspectLocalSession({ sessionId: nativeId }, context), { blocked: 'SESSION_ACTIVE_WRITER' });
    } finally {
      await writer.close();
    }
    const sessions = join(profile, 'sessions');
    await mkdir(sessions);
    await writeFile(join(sessions, process.pid + '.json'), JSON.stringify({ sessionId: nativeId, pid: process.pid }));
    assert.deepEqual(await actions.inspectLocalSession({ sessionId: nativeId }, context), { blocked: 'SESSION_ACTIVE_WRITER' });
  }
});

test('the recent index tail cannot assert first-prompt provenance for clipped history', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-history-index-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = JSON.stringify({ sessionId: nativeId, project: root, timestamp: 1234, display: 'hello' });
  await writeFile(join(root, 'history.jsonl'), 'x'.repeat(2 * 1024 * 1024) + '\n' + entry);
  const { sessions, limited } = await readClaudeRecentSessionIndex(1, root);
  assert.equal(limited, true);
  assert.equal(sessions[0].sessionId, nativeId);
  assert.equal(sessions[0].firstPrompt, '');
  assert.equal(sessions[0].recentPrompt, 'hello');
});
