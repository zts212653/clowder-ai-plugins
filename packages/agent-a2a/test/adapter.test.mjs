import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/index.mjs';

for (const status of ['TASK_STATE_COMPLETED', 'COMPLETED']) {
  test('HTTP A2A projects artifacts for tasks/send status ' + status, async () => {
    const { actions } = plugin.create().start();
    const sessionId = 'role-session';
    assert.deepEqual(actions['a2a.openSession']({ sessionId }), {
      ok: true,
      binding: { state: 'pending_first_input' },
    });
    const events = await Array.fromAsync(actions['a2a.startTurn'](
      { sessionId, invocationId: 'turn-1', prompt: 'hello' },
      { signal: new AbortController().signal, nativeRuntime: {
        requestJson: async ({ requestId, body }) => {
          assert.deepEqual(body, {
            jsonrpc: '2.0',
            id: requestId,
            method: 'tasks/send',
            params: { id: requestId, message: { role: 'user', parts: [{ type: 'text', text: 'hello' }] } },
          });
          return { status: 200, payload: { id: requestId, result: {
            status,
            artifacts: [{ parts: [{ type: 'text', text: 'response' }] }],
          } } };
        },
      } },
    ));
    assert.deepEqual(events, [{ type: 'output', text: 'response' }, { type: 'done', outcome: 'completed' }]);
  });
}

test('HTTP A2A reports INPUT_REQUIRED as additional input without claiming completion', async () => {
  const { actions } = plugin.create().start();
  const sessionId = 'role-session';
  actions['a2a.openSession']({ sessionId });
  const events = await Array.fromAsync(actions['a2a.startTurn'](
    { sessionId, invocationId: 'turn-1', prompt: 'hello' },
    { signal: new AbortController().signal, nativeRuntime: {
      requestJson: async ({ requestId }) => ({
        status: 200,
        payload: { id: requestId, result: { status: 'INPUT_REQUIRED' } },
      }),
    } },
  ));
  assert.deepEqual(events[0], { type: 'status', detail: 'A2A agent requires additional input' });
  assert.equal(events.at(-1)?.outcome, 'failed');
});

test('cancelling local wait after dispatch does not confirm remote task termination', async () => {
  const { actions } = plugin.create().start();
  const sessionId = 'role-session';
  actions['a2a.openSession']({ sessionId });
  const started = Promise.withResolvers();
  const result = Array.fromAsync(actions['a2a.startTurn'](
    { sessionId, invocationId: 'turn-1', prompt: 'hello' },
    { signal: new AbortController().signal, nativeRuntime: {
      requestJson: (request, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve(request);
      }),
    } },
  ));
  const request = await started.promise;
  assert.deepEqual(actions['a2a.cancel']({ sessionId, invocationId: 'turn-1' }), { ok: false, code: 'unsupported' });
  const [message, diagnostic, done] = await result;
  assert.match(message.message, /remote task termination is unconfirmed/);
  assert.deepEqual(diagnostic, {
    type: 'diagnostics',
    diagnostics: {
      cancellationDiagnostics: {
        localWaitCancelled: true,
        remoteTermination: 'unconfirmed',
        remoteExecution: { kind: 'a2a_task', id: request.body.params.id },
      },
    },
  });
  assert.equal(done.outcome, 'cancelled');
});

test('a zero-config remote endpoint is needs-setup rather than a ready local client', () => {
  const { actions } = plugin.create().start();
  assert.equal(actions['a2a.describe']().title, '远端智能体接入（A2A）');
  const unconfigured = actions['a2a.detect']({});
  assert.equal(unconfigured.status, 'ready');
  assert.equal(unconfigured.requiresSetup, true);
  assert.equal(unconfigured.onboardingEligible, false);
  assert.equal(unconfigured.setupTarget, 'inline');
  assert.ok(unconfigured.setupHint.includes('端点'));
  const configured = actions['a2a.detect']({ endpointConfigured: true });
  assert.equal(configured.requiresSetup, false);
  assert.equal(configured.onboardingEligible, true);
  assert.equal(
    actions['a2a.detect']({}, { nativeRuntime: { requestJson: async () => ({}) } }).requiresSetup,
    false,
  );
});
