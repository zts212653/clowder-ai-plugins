import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, member, nativeThread, turn } from './fixture.mjs';

const resume = { nativeSessionId: nativeThread };
const resumedMember = { ...member, resume };

test('cold resume supplies the Host role as a collaboration instruction and preserves model and effort precedence', async (t) => {
  const f = fixture();
  t.after(() => f.stop());
  const input = { ...resumedMember, model: 'open-model', effort: 'low' };
  assert.deepEqual(await f.actions.openSession(input, f.context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeThread },
  });
  const [{ writes }] = f.processes;
  assert.deepEqual(writes[0].params.capabilities, { experimentalApi: true });
  assert.deepEqual(writes[3].params, { threadId: nativeThread, excludeTurns: true,
    cwd: member.cwd, developerInstructions: member.instructions, sandbox: 'read-only', approvalPolicy: 'never' });
  for (const [overrides, preferences] of [
    [{}, { model: 'open-model', reasoning_effort: 'low' }],
    [{ model: 'live-model', effort: 'high' }, { model: 'live-model', reasoning_effort: 'high' }],
    [{ model: null, effort: null }, { model: 'gpt-5.2', reasoning_effort: 'medium' }],
  ]) {
    const events = await Array.fromAsync(f.actions.startTurn({ ...turn, ...overrides }, f.context));
    assert.equal(events.at(-1).outcome, 'completed');
    const written = writes.filter(({ method }) => method === 'turn/start').at(-1);
    assert.deepEqual(written.params, { threadId: nativeThread,
      input: [{ type: 'text', text: turn.prompt, text_elements: [] }],
      collaborationMode: { mode: 'default', settings: { ...preferences, developer_instructions: member.instructions } },
    });
  }
  assert.equal(writes.some(({ method }) => method === 'thread/inject_items'), false);
});

test('native fallback preserves an unset reasoning effort', async (t) => {
  const f = fixture({ resumePreferences: { model: 'gpt-5.2', reasoningEffort: null } });
  t.after(() => f.stop());
  assert.equal((await f.actions.openSession(resumedMember, f.context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(f.processes[0].writes.find(({ method }) => method === 'turn/start').params.collaborationMode,
    { mode: 'default', settings: { model: 'gpt-5.2', reasoning_effort: null, developer_instructions: member.instructions } });
});

test('new sessions and resumptions without a role keep the ordinary native turn shape', async (t) => {
  for (const input of [member, { ...resumedMember, instructions: undefined }, { ...resumedMember, instructions: '  ' }]) {
    const f = fixture({ initializeUserAgent: 'clowder-ai/0.174.0 (Windows; x86_64)' });
    t.after(() => f.stop());
    assert.equal((await f.actions.openSession(input, f.context)).ok, true);
    const events = await Array.fromAsync(f.actions.startTurn({ ...turn, model: 'plain', effort: 'low' }, f.context));
    assert.equal(events.at(-1).outcome, 'completed');
    const [{ writes }] = f.processes;
    assert.deepEqual(writes[0].params.capabilities, {});
    assert.deepEqual(writes.find(({ method }) => method === 'turn/start').params, { threadId: nativeThread,
      input: [{ type: 'text', text: turn.prompt, text_elements: [] }], model: 'plain', effort: 'low' });
  }
});

test('role-aware resume accepts newer stable App Server releases', async (t) => {
  for (const version of ['0.173.1', '0.174.0', '1.0.0']) {
    const f = fixture({ initializeUserAgent: `clowder-ai/${version} (Windows; x86_64)` });
    t.after(() => f.stop());
    assert.deepEqual(await f.actions.openSession(resumedMember, f.context), {
      ok: true, binding: { state: 'bound', nativeSessionId: nativeThread },
    });
    assert.equal((await Array.fromAsync(f.actions.startTurn(turn, f.context))).at(-1).outcome, 'completed');
  }
});

test('role-aware resume rejects unsupported App Server versions before opening the thread', async (t) => {
  for (const userAgent of ['clowder-ai/0.172.9 (Windows)', 'clowder-ai/0.174.0-alpha.1 (Windows)', 'other/1.0.0 (Windows)']) {
    const f = fixture({ initializeUserAgent: userAgent });
    t.after(() => f.stop());
    assert.deepEqual(await f.actions.openSession(resumedMember, f.context), {
      ok: false, code: 'failed', reason: 'Codex role-aware resume requires App Server 0.173.0 or newer',
    });
    const [{ writes, lifecycle }] = f.processes;
    assert.deepEqual(writes.map(({ method }) => method), ['initialize']);
    assert.equal(lifecycle.ended, true);
  }
});
