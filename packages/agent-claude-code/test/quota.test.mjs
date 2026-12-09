import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

const actualModel = 'claude-fable-5-' + 'a'.repeat(200 - 'claude-fable-5-'.length);
const assistant = (model) => ({ type: 'assistant', message: { model } });
const rate = (unifiedWindows) => ({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows } });
const result = { type: 'result', subtype: 'success', is_error: false };
const observedAt = 1_810_000_000_000;

function contextFor(events, captures = []) {
  const signal = new AbortController().signal;
  return {
    signal,
    nativeRuntime: {
      terminal: {
        async capture(input, signal) {
          captures.push([input, signal]);
          return { observedAt, output: events.map((event) => JSON.stringify(event)).join('\n') };
        },
      },
    },
  };
}

test('Claude quota preserves the exact actual model, last keyed snapshot and status-only or unknown windows', async () => {
  const quota = plugin.create().start().actions.quota;
  const captures = [];
  const context = contextFor([
    null,
    assistant('claude-provisional'),
    rate({ provisional: { utilization: 0.7 } }),
    assistant(actualModel),
    rate({
      five_hour: { utilization: 0, resetsAt: 1794870000.0001, status: 'allowed' },
      seven_day_overage_included: { status: 'allowed_warning' },
      future_window: { utilization: 2, resetsAt: -1 },
    }),
    rate({}),
    result,
  ], captures);
  assert.deepEqual(await quota({}, context), {
    source: 'native-command',
    observedAt,
    model: actualModel,
    windowsById: {
      five_hour: { used: 0, resetsAtEpochSeconds: 1794870000.0001, status: 'allowed' },
      seven_day_overage_included: { status: 'allowed_warning' },
      future_window: {},
    },
  });
  assert.deepEqual(captures, [[{ submit: '/usage' }, context.signal]]);
});

test('Claude quota does not emit a reading for a failed, model-less, or unrepresentable sample', async () => {
  const quota = plugin.create().start().actions.quota;
  const window = rate({ future: { status: 'rejected' } });
  const context = contextFor([assistant(actualModel), window, result, { ...result, is_error: true }]);
  await assert.rejects(quota({}, context), /claude_quota_reading_unavailable/);
  await assert.rejects(quota({}, contextFor([window, result])), /claude_quota_reading_unavailable/);
  await assert.rejects(quota({}, contextFor([assistant(actualModel + 'x'), window, result])), /claude_quota_reading_unavailable/);
});
