import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streamAgyAcpTurn } from '../src/acp-turn.mjs';

const diagnostic = '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found';

async function turn(parts, stopReason = 'end_turn') {
  const acp = {
    async *prompt() {
      for (const text of parts) {
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
        yield { kind: 'update', update: { sessionId: 'native', update } };
      }
      yield { kind: 'terminal', finalResponse: true, stopReason };
    },
  };
  return Array.fromAsync(streamAgyAcpTurn(acp, { sessionId: 'host', prompt: 'hello' }, 'native', new AbortController().signal));
}

test('AGY executor rejection alone fails even across chunk boundaries', async () => {
  for (const chunks of [[diagnostic], [diagnostic.slice(0, 23), diagnostic.slice(23), '\n']]) {
    const events = await turn(chunks);
    assert.equal(events.at(-1).outcome, 'failed');
    assert.equal(events.at(-1).errorCode, 'model_unavailable');
    assert.equal(events.at(-2).disposition, 'terminal');
    assert.match(events.at(-2).message, /模型/);
  }
});

test('AGY preserves quoted errors, normal output, cancellation and empty turns', async () => {
  for (const parts of [['1'], ['Example: ', diagnostic], [diagnostic, '\nHere is the cause.'], ['x'.repeat(1024), diagnostic]]) {
    const events = await turn(parts);
    assert.equal(events.at(-1).outcome, 'completed');
    assert.equal(events.filter(e => e.type === 'output').map(e => e.text).join(''), parts.join(''));
  }
  assert.equal((await turn([diagnostic], 'cancelled')).at(-1).outcome, 'cancelled');
  assert.equal((await turn([])).at(-1).outcome, 'failed');
});
