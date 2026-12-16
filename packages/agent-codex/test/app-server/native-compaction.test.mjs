import assert from 'node:assert/strict';
import test from 'node:test';
import entry from '../../src/index.mjs';
import { fixture, member, nativeThread, nativeTurn, turn } from './fixture.mjs';

const sessionId = 'native-thread-1';
const item = { method: 'item/completed', params: {
  threadId: sessionId, turnId: 'compact-turn-1', item: { id: 'compact-item-1', type: 'contextCompaction' },
} };
const terminal = { method: 'turn/completed', params: {
  threadId: sessionId, turn: { id: item.params.turnId, status: 'completed' },
} };
const signal = new AbortController().signal;

test('automatic compaction reports one public observation for the exact ordinary root turn', async (t) => {
  const f = fixture({ onTurnStart({ reply, send }) {
    reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
    const event = { method: 'item/completed', params: { threadId: nativeThread, turnId: nativeTurn,
      item: { type: 'contextCompaction', id: 'root-item' } } };
    for (const observed of [
      ...['valueOf', 'hasOwnProperty', 'toString', 'constructor', '__proto__', 'turn/interrupted', 'thread/compacted']
        .map(method => ({ ...event, method })),
      { ...event, params: { ...event.params, threadId: 'foreign' } },
      { ...event, params: { ...event.params, turnId: 'older' } },
      { ...event, params: { ...event.params, turnId: '' } },
      { ...event, params: { ...event.params, item: { type: 'contextCompaction' } } },
      { ...event, method: 'item/started' },
      event, event,
    ]) send(observed);
    send({ method: 'turn/completed', params: { threadId: nativeThread, turn: { id: nativeTurn, status: 'completed' } } });
  } });
  t.after(() => f.stop());
  assert.equal((await f.actions.openSession(member, f.context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(events.filter(({ type }) => type === 'compaction_observed'), [{
    type: 'compaction_observed',
    observation: {
      eventId: 'context-compaction:codex:app_server:native-thread:native-turn:root-item',
      runtimeSessionId: nativeThread,
      evidenceRef: 'codex_app_server_context_compaction:native-thread:native-turn:root-item',
    },
  }]);
});

async function compact(events, failure) {
  const worker = await entry.create().start();
  try {
    return await worker.actions['codex.compact'](
      { sessionId, carrier: 'app_server' },
      { nativeRuntime: events && {
        async withControlConnection(scopedSignal, run, notify) {
          assert.equal(scopedSignal, signal);
          return run({
            async request(method, params) {
              assert.deepEqual(params, { threadId: sessionId });
              if (method === 'thread/resume') return { thread: { id: sessionId } };
              assert.equal(method, 'thread/compact/start');
              events.forEach(notify);
              if (failure) throw new Error(failure);
              return {};
            },
          });
        },
      }, signal },
    );
  } finally {
    await worker.stop();
  }
}

test('packaged compact action waits for its exact item and turn in either order', async () => {
  for (const ordered of [[item, terminal], [terminal, item]]) {
    const result = await compact([
      { ...item, params: { ...item.params, threadId: 'other-thread' } },
      { ...terminal, params: { ...terminal.params, turn: { ...terminal.params.turn, id: 'other-turn' } } },
      ...ordered,
    ]);
    assert.deepEqual(result, {
      eventId: 'context-compaction:codex:app_server:native-thread-1:compact-turn-1:compact-item-1',
      runtimeSessionId: sessionId,
      evidenceRef: 'codex_app_server_context_compaction:native-thread-1:compact-turn-1:compact-item-1',
    });
  }
});

test('packaged compact rejects failed, lost or ungranted terminal evidence', async () => {
  await assert.rejects(compact([
    item, { ...terminal, params: { ...terminal.params, turn: { ...terminal.params.turn, status: 'failed' } } },
  ]), /authoritative_compaction_turn_failed:failed/);
  await assert.rejects(compact([item], 'authoritative_native_rpc_stream_closed'), /authoritative_compaction_stream_closed/);
  await assert.rejects(compact(undefined), /authoritative_compaction_scope_unavailable/);
});

test('compact reports a disconnected declared process as missing terminal evidence', async (t) => {
  const f = fixture({
    resumeThread: sessionId,
    onResume: () => f.processes[0].disconnect(),
    onAccountRead({ reply }) { reply({ account: { type: 'chatgpt' } }); },
  });
  t.after(() => f.stop());
  let authenticated = false;
  await assert.rejects(f.actions.compact({ sessionId }, {
    signal,
    nativeRuntime: {
      async withControlProcess(scopedSignal, run) {
        const process = await f.context.nativeRuntime.openProcess({ hostSessionId: sessionId }, scopedSignal);
        return run({
          process,
          account: { mode: 'auto', cwd: member.cwd, stateDirectory: member.cwd },
          readCurrentPrincipal: async () => { authenticated = true; return {}; },
        });
      },
    },
  }), /authoritative_compaction_stream_closed/);
  assert.equal(authenticated, true);
});
