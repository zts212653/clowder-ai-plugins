import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeOpenCodeEvent } from '../../src/run-json/opencode-event-parser.mjs';

const frame = (type, part) => ({ type, part, timestamp: 42, sessionID: 'ses_fixture' });

test('normalizes session IDs, ordinary output, and reasoning without merging their channels', () => {
  assert.deepEqual(normalizeOpenCodeEvent(frame('step_start')), {
    kind: 'session_init', sessionId: 'ses_fixture', timestamp: 42,
  });
  assert.deepEqual(normalizeOpenCodeEvent(frame('text', { type: 'text', text: 'Context usage at 72%' })), {
    kind: 'text', text: 'Context usage at 72%', timestamp: 42,
  });
  for (const type of ['reasoning', 'text']) {
    assert.deepEqual(normalizeOpenCodeEvent(frame(type, { type: 'reasoning', text: 'A note' })), {
      kind: 'thinking', text: 'A note', timestamp: 42,
    });
  }
  for (const unknown of [undefined, 'trace', {}, frame('unknown'), frame('reasoning', { text: '' })]) {
    assert.deepEqual(normalizeOpenCodeEvent(unknown), { kind: 'ignored' });
  }
});

test('keeps provider tool names and inputs distinct from conversation routing', () => {
  for (const agent of ['oracle', 'librarian', 'frontend']) {
    const input = { agent, task: 'fixture' };
    assert.deepEqual(normalizeOpenCodeEvent(frame('tool_use', { tool: 'delegate-task', state: { input } })), {
      kind: 'tool', name: 'delegate-task', input, timestamp: 42,
    });
  }
});

test('reports authoritative cached and fresh usage without inventing context capacity', () => {
  const usage = (part) => normalizeOpenCodeEvent(frame('step_finish', part));
  assert.deepEqual(usage({ cost: 0.01, tokens: { total: 36937 } }).usage, { totalTokens: 36937, costUsd: 0.01 });
  assert.deepEqual(usage({ tokens: { input: 671, output: 200, cache: { read: 21000, write: 390 } } }).usage, {
    inputTokens: 22061, lastTurnInputTokens: 22061, cacheReadTokens: 21000, cacheCreationTokens: 390, outputTokens: 200,
  });
  assert.deepEqual(usage({ tokens: { cache: { write: 64 } } }).usage, {
    inputTokens: 64, lastTurnInputTokens: 64, cacheCreationTokens: 64,
  });
  assert.deepEqual(usage({ tokens: { input: 'malformed', output: -1, cache: { read: null } } }), { kind: 'ignored' });
});

test('provider error payloads stop the turn without a raw message or body crossing the event boundary', () => {
  for (const error of [
    { type: 'provider.auth', message: 'private header value', response: { body: 'private body' } },
    { name: 'APIError', data: { message: 'private header value' } },
    { message: { private: 'private body' } },
  ]) {
    assert.deepEqual(normalizeOpenCodeEvent({ ...frame('error'), error }), { kind: 'error', timestamp: 42 });
  }
});
