import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streamKimiAcpTurn } from '../src/kimi-acp-turn.mjs';

const quota = {
  reason: 'failed',
  'error.name': 'APIProviderQuotaExhaustedError',
  'error.code': 'provider.api_error',
  'error.details.statusCode': 429,
  'error.message': 'You have reached your weekly (7-day) usage limit.',
};

function fixture(t, { text, ledger, cancelled, sessionId = 'resume' } = {}) {
  const prompts = [];
  const signal = new AbortController();
  const acp = {
    async *prompt(input) {
      prompts.push(input.hostSessionId);
      if (text) yield {
        kind: 'update',
        update: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      };
      if (cancelled) signal.abort();
      yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true, terminalLedger: ledger };
    },
  };
  return {
    prompts,
    run: () => Array.fromAsync(streamKimiAcpTurn(
      acp, { sessionId, prompt: 'hello' }, sessionId, AbortSignal.any([t.signal, signal.signal]),
    )),
  };
}

test('Kimi ACP reports a quota failure even when end_turn had no output', async (t) => {
  const result = await fixture(t, { ledger: quota }).run();
  assert.match(result[0].detail, /weekly \(7-day\) usage limit/);
  assert.match(result[0].detail, /HTTP 429.*APIProviderQuotaExhaustedError|APIProviderQuotaExhaustedError.*HTTP 429/);
  assert.deepEqual(result.at(-1), { type: 'done', outcome: 'failed', errorCode: 'empty_response' });
});

test('Kimi ACP keeps partial text and the real provider failure', async (t) => {
  const result = await fixture(t, { text: 'partial', ledger: quota }).run();
  assert.deepEqual(result[0], { type: 'output', text: 'partial' });
  assert.match(result[1].detail, /失败前已输出部分内容.*weekly/);
  assert.deepEqual(result.at(-1), { type: 'done', outcome: 'failed', errorCode: 'prompt_failure' });
});

test('Kimi ACP leaves the cause unknown without terminal evidence', async (t) => {
  const result = await fixture(t).run();
  assert.match(result[0].detail, /上游未提供失败原因/);
  assert.deepEqual(result.at(-1), { type: 'done', outcome: 'failed', errorCode: 'empty_response' });
});

test('Kimi ACP cancellation takes precedence over failed ledger evidence', async (t) => {
  const result = await fixture(t, { text: 'partial', ledger: quota, cancelled: true }).run();
  assert.deepEqual(result, [{ type: 'output', text: 'partial' }, { type: 'done', outcome: 'cancelled' }]);
});

test('a newly bound ACP session reports only its own failure', async (t) => {
  const { prompts: resumedPrompts, run: resume } = fixture(t, { sessionId: 'resume' });
  const { prompts: freshPrompts, run: fresh } = fixture(t, { sessionId: 'fresh', ledger: quota });
  assert.match((await resume())[0].detail, /上游未提供失败原因/);
  assert.match((await fresh())[0].detail, /weekly \(7-day\) usage limit/);
  assert.deepEqual([...resumedPrompts, ...freshPrompts], ['resume', 'fresh']);
});

test('a known Kimi ACP failure is surfaced without replaying the prompt', async (t) => {
  const { prompts, run } = fixture(t, { ledger: quota });
  const result = await run();
  assert.match(result[0].detail, /weekly \(7-day\) usage limit/);
  assert.deepEqual(prompts, ['resume']);
});
