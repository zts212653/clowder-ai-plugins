import assert from 'node:assert/strict';
import plugin from '../../src/adapter.mjs';

export async function replayStreamJson(nativeSessionId, records) {
  const session = {
    sessionId: 'fixture-host-session',
    instructions: 'Fixture agent instructions',
    resume: { nativeSessionId },
  };
  const { actions } = plugin.create().start();
  const context = {
    signal: AbortSignal.timeout(5000),
    nativeRuntime: {
      prepare: async () => ({ agentFile: 'fixture-agent/agent.md', nativeSessionId }),
      async *run() {
        yield { kind: 'record', value: { event: 'init', conversation_id: nativeSessionId } };
        for (const value of records) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  assert.deepEqual(await actions.openSession(session, context), {
    ok: true,
    binding: { state: 'bound', nativeSessionId },
  });
  return Array.fromAsync(actions.startTurn({ ...session, invocationId: 'fixture-turn', prompt: 'Replay' }, context));
}
