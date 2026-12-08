import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../../src/index.mjs';

const goal = plugin.create().start().actions['codex-app-server.goal'];
const sessionId = 'native-thread-1';
const signal = new AbortController().signal;
const reply = {
  threadId: sessionId, objective: 'Ship Phase C', status: 'active', tokenBudget: 20000,
  tokensUsed: 0, timeUsedSeconds: 0, createdAt: 100, updatedAt: 101,
};

test('the registered Worker interprets a scoped native goal receipt without selecting the operation', async () => {
  for (const [action, response, expected] of [
    ['set', { goal: reply }, Object.fromEntries(Object.entries(reply).filter(([key]) => key !== 'threadId'))],
    ['get', { goal: null }, null],
    ['clear', { cleared: true }, null],
  ]) {
    const requests = [];
    const result = await goal({ sessionId, action }, { signal, nativeRuntime: {
      async executeControl(...args) {
        requests.push(args);
        return response;
      },
    } });
    assert.deepEqual(result, { action, runtimeSessionId: sessionId, goal: expected });
    assert.deepEqual(requests, [[signal]]);
  }
});

test('goal refuses missing authority, different native IDs and incomplete provider receipts', async () => {
  await assert.rejects(goal({ sessionId, action: 'set' }, { signal }), /goal_scope_unavailable/);
  for (const response of [
    { goal: { ...reply, threadId: 'other-thread' } },
    { goal: { ...reply, status: 'unknown' } },
    { goal: { ...reply, updatedAt: NaN } },
    { goal: null },
  ]) {
    await assert.rejects(goal({ sessionId, action: 'set' }, {
      signal, nativeRuntime: { executeControl: async () => response },
    }), /goal_response_invalid/);
  }
  await assert.rejects(goal({ sessionId, action: 'clear' }, {
    signal, nativeRuntime: { executeControl: async () => ({ cleared: false }) },
  }), /goal_response_invalid/);
});
