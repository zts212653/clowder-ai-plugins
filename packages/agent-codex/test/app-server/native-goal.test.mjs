import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../../src/index.mjs';

const actions = plugin.create().start().actions;
const goal = (input, context) => actions['codex.goal']({ ...input, carrier: 'app_server' }, context);
const sessionId = 'native-thread-1';
const signal = new AbortController().signal;
const reply = {
  threadId: sessionId, objective: 'Ship Phase C', status: 'active', tokenBudget: 20000,
  tokensUsed: 0, timeUsedSeconds: 0, createdAt: 100, updatedAt: 101,
};

function scopedGoal(response, requests = [], resumeId = sessionId) {
  return {
    async withControlConnection(scopedSignal, run) {
      assert.equal(scopedSignal, signal);
      return run({
        async request(method, params) {
          requests.push([method, params]);
          return method === 'thread/resume' ? { thread: { id: resumeId } } : response;
        },
      });
    },
  };
}

test('the registered Worker reuses the scoped native session and sends each selected goal control', async () => {
  for (const [action, response, expected] of [
    ['set', { goal: reply }, Object.fromEntries(Object.entries(reply).filter(([key]) => key !== 'threadId'))],
    ['get', { goal: null }, null],
    ['clear', { cleared: true }, null],
  ]) {
    const requests = [];
    const extra = action === 'set' ? { objective: 'Ship Phase C', status: 'active', tokenBudget: 20000 } : {};
    const result = await goal({ sessionId, request: { action, ...extra } }, {
      signal, nativeRuntime: scopedGoal(response, requests),
    });
    assert.deepEqual(result, { action, runtimeSessionId: sessionId, goal: expected });
    assert.deepEqual(requests, [
      ['thread/resume', { threadId: sessionId }],
      [`thread/goal/${action}`, { threadId: sessionId, ...extra }],
    ]);
  }
});

test('goal refuses missing authority, different native IDs and incomplete provider receipts', async () => {
  const set = { sessionId, request: { action: 'set' } };
  await assert.rejects(goal(set, { signal }), /goal_scope_unavailable/);
  for (const response of [
    { goal: { ...reply, threadId: 'other-thread' } },
    { goal: { ...reply, status: 'unknown' } },
    { goal: { ...reply, updatedAt: NaN } },
    { goal: null },
  ]) await assert.rejects(goal(set, { signal, nativeRuntime: scopedGoal(response) }), /goal_response_invalid/);
  const clear = { sessionId, request: { action: 'clear' } };
  await assert.rejects(goal(clear, { signal, nativeRuntime: scopedGoal({ cleared: false }) }), /goal_response_invalid/);
  const requests = [];
  await assert.rejects(goal(clear, { signal, nativeRuntime: scopedGoal({ cleared: true }, requests, 'foreign') }), /rejoin_mismatch/);
  assert.deepEqual(requests.map(([method]) => method), ['thread/resume']);
});
