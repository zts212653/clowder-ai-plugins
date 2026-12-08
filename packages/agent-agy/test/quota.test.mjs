import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from '../src/index.mjs';

const usage = (groups) => ({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
const observedAt = 1_810_000_000_000;

test('Antigravity quota reads only /usage and reports the existing pools, windows and reset precision', async () => {
  const captures = [];
  const signal = new AbortController().signal;
  const observation = await plugin.create().start().actions['agy.quota'](
    {},
    {
      signal,
      nativeRuntime: {
        terminal: {
          async capture(input, captureSignal) {
            captures.push([input, captureSignal]);
            return {
              observedAt,
              output: 'starting\n' + JSON.stringify({ result: usage([
                { name: 'Gemini Models', buckets: [
                  {
                    id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.48656,
                    reset_time: '2026-11-20T23:28:16Z',
                  },
                  { id: 'gemini-disabled', remaining_fraction: 0, disabled: true },
                ] },
                { name: 'Claude and GPT Models', buckets: [
                  {
                    id: '3p-5h', window: '5h', remaining_fraction: 1,
                    reset_time: '0001-01-01T00:00:00Z',
                  },
                  { id: '3p-invalid', remaining_fraction: 1.1 },
                ] },
                { name: 'Other', buckets: [
                  {
                    id: 'other', name: 'Remaining', remaining_fraction: 0,
                    reset_time: '2026-11-20T23:28:16+02:00',
                  },
                ] },
              ]) }),
            };
          },
        },
      },
    },
  );
  assert.deepEqual(captures, [[{ submit: '/usage' }, signal]]);
  assert.deepEqual(observation, {
    source: 'native-command',
    observedAt,
    windows: [
      { id: 'agy-gemini', label: 'Gemini · 每周使用限额', unit: 'ratio', used: 0.5134, resetsAt: '2026-11-20T23:28:16Z' },
      { id: 'agy-claude-gpt', label: 'Claude / GPT · 5小时使用限额', unit: 'ratio', used: 0 },
      { id: 'agy-other', label: 'Other · Remaining', unit: 'ratio', used: 1, resetsAt: '2026-11-20T21:28:16.000Z' },
    ],
  });
});

test('Antigravity quota fails closed on missing transport, permission failure and invalid observations', async () => {
  const quota = plugin.create().start().actions['agy.quota'];
  const signal = new AbortController().signal;
  await assert.rejects(quota({}, { signal }), /native_runtime_port_unavailable/);
  for (const output of [
    JSON.stringify({ ...usage([{ name: 'Gemini', buckets: [{ remaining_fraction: 1 }] }]), status: 'PERMISSION_DENIED' }),
    JSON.stringify({ status: 'SUCCESS', command: { name: 'history', data: { groups: [] } } }),
    'not-json',
  ]) {
    await assert.rejects(
      quota({}, { signal, nativeRuntime: { terminal: { capture: async () => ({ observedAt, output }) } } }),
      /quota observation unavailable/,
    );
  }
});
