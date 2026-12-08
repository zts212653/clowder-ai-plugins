import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createCodexServedModelTracker, parseCodexSseTraceLine } from '../src/native-served-model.mjs';

const CREATED_LINE =
  '2026-09-21T07:05:50.783078Z TRACE codex_api::sse::responses: SSE event: {"type":"response.created","response":{"id":"resp_0d46","object":"response","created_at":1789974349,"status":"in_progress","model":"gpt-5.6-luna","prompt_cache_key":"01a0c2c8-f74f-7682-882d-6ad262be6248"},"sequence_number":0}';
const COMPLETED_LINE =
  '2026-09-21T07:05:55.000000Z TRACE codex_api::sse::responses: SSE event: {"type":"response.completed","response":{"id":"resp_0d46","object":"response","status":"completed","model":"gpt-5.6-luna","prompt_cache_key":"01a0c2c8-f74f-7682-882d-6ad262be6248"},"sequence_number":9}';

describe('F319 parseCodexSseTraceLine', () => {
  test('extracts model, response id and prompt cache key from response.created', () => {
    const observation = parseCodexSseTraceLine(CREATED_LINE);
    assert.deepEqual(observation, {
      eventType: 'response.created',
      responseId: 'resp_0d46',
      servedModel: 'gpt-5.6-luna',
      // Phase B.2: the source names the transport the line came from.
      source: 'sse_response_object',
      promptCacheKey: '01a0c2c8-f74f-7682-882d-6ad262be6248',
    });
  });

  test('ignores delta events and unrelated log lines', () => {
    assert.equal(
      parseCodexSseTraceLine(
        'TRACE codex_api::sse::responses: SSE event: {"type":"response.output_text.delta","delta":"OK"}',
      ),
      undefined,
    );
    assert.equal(parseCodexSseTraceLine('2026-09-21T06:29:08Z  INFO codex_core::shell_snapshot: created'), undefined);
    assert.equal(parseCodexSseTraceLine(''), undefined);
  });

  test('malformed JSON or missing model is "unobserved", never a default value', () => {
    assert.equal(parseCodexSseTraceLine('SSE event: {"type":"response.created","response":'), undefined);
    assert.equal(
      parseCodexSseTraceLine('SSE event: {"type":"response.created","response":{"id":"resp_x"}}'),
      undefined,
    );
  });
});

describe('F319 createCodexServedModelTracker', () => {
  test('starts unobserved and reports the latest observation', () => {
    const tracker = createCodexServedModelTracker();
    assert.equal(tracker.snapshot(), undefined);
    tracker.onStderrLine(CREATED_LINE);
    assert.deepEqual(tracker.snapshot(), {
      servedModel: 'gpt-5.6-luna',
      servedResponseId: 'resp_0d46',
      servedModelSource: 'sse_response_object',
    });
    tracker.onStderrLine(COMPLETED_LINE);
    assert.equal(tracker.snapshot()?.servedResponseId, 'resp_0d46');
    assert.equal(tracker.observationCount(), 2);
  });

  test('reassembles a trace line split across chunks only when fed whole lines', () => {
    const tracker = createCodexServedModelTracker();
    tracker.onStderrLine('garbage before');
    tracker.onStderrLine(CREATED_LINE);
    assert.equal(tracker.snapshot()?.servedModel, 'gpt-5.6-luna');
  });
});

describe('F319 Phase B createCodexHostServedModelRegistry', () => {
  const HOST_LINE = (key, model, id) =>
    `2026-09-21T10:00:00.000000Z TRACE codex_api::sse::responses: SSE event: {"type":"response.created","response":{"id":"${id}","object":"response","status":"in_progress","model":"${model}","prompt_cache_key":"${key}"},"sequence_number":0}`;

  test('keys observations by prompt_cache_key (= Codex thread id) and keeps the latest', async () => {
    const { createCodexHostServedModelRegistry, snapshotFromHostEntry } = await import(
      '../src/native-served-model.mjs'
    );
    let clock = 1000;
    const registry = createCodexHostServedModelRegistry({ now: () => clock });
    registry.ingestStderrLine('INFO codex_core: noise');
    registry.ingestStderrLine(HOST_LINE('thread-a', 'gpt-5.6-luna', 'resp_a1'));
    clock = 2000;
    registry.ingestStderrLine(HOST_LINE('thread-b', 'gpt-5.6-sol', 'resp_b1'));
    clock = 3000;
    registry.ingestStderrLine(HOST_LINE('thread-a', 'gpt-6-astra', 'resp_a2'));
    assert.equal(registry.size(), 2);
    const a = registry.lookup('thread-a');
    assert.equal(a?.servedModel, 'gpt-6-astra');
    assert.equal(a?.responseId, 'resp_a2');
    assert.equal(a?.observedAt, 3000);
    assert.deepEqual(snapshotFromHostEntry(a), {
      servedModel: 'gpt-6-astra',
      servedResponseId: 'resp_a2',
      servedModelSource: 'sse_response_object',
    });
    assert.equal(registry.lookup('thread-c'), undefined, 'unknown thread is unobserved');
  });

  test('sinceMs fences out observations from before the invocation started', async () => {
    const { createCodexHostServedModelRegistry } = await import('../src/native-served-model.mjs');
    let clock = 5000;
    const registry = createCodexHostServedModelRegistry({ now: () => clock });
    registry.ingestStderrLine(HOST_LINE('thread-a', 'gpt-5.6-luna', 'resp_old'));
    assert.equal(registry.lookup('thread-a', 6000), undefined, 'older than the invocation → unobserved');
    clock = 7000;
    registry.ingestStderrLine(HOST_LINE('thread-a', 'gpt-5.6-luna', 'resp_new'));
    assert.equal(registry.lookup('thread-a', 6000)?.responseId, 'resp_new');
  });

  test('lines without prompt_cache_key are ignored and the registry stays bounded', async () => {
    const { createCodexHostServedModelRegistry } = await import('../src/native-served-model.mjs');
    const registry = createCodexHostServedModelRegistry({ maxEntries: 2 });
    registry.ingestStderrLine(
      'SSE event: {"type":"response.created","response":{"id":"resp_x","model":"gpt-5.6-sol"}}',
    );
    assert.equal(registry.size(), 0);
    registry.ingestStderrLine(HOST_LINE('t1', 'm', 'r1'));
    registry.ingestStderrLine(HOST_LINE('t2', 'm', 'r2'));
    registry.ingestStderrLine(HOST_LINE('t3', 'm', 'r3'));
    assert.equal(registry.size(), 2);
    assert.equal(registry.lookup('t1'), undefined, 'oldest thread evicted');
    assert.ok(registry.lookup('t3'));
  });
});


test('the signed App Server helper rejects native stdout impersonation and forwards exact model evidence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-helper-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const descriptor = join(root, 'input.json');
  const thread = 'fixture-thread', id = 'resp_exact_trace';
  const proprietary = {
    type: 'response.completed',
    response: { id, model: 'gpt-5.6-luna', status: 'completed', prompt_cache_key: thread },
  };
  const trace = 'TRACE codex_api::sse::responses: SSE event: ' + JSON.stringify(proprietary);
  await writeFile(descriptor, JSON.stringify({
    command: process.execPath,
    args: ['-e', [
      'console.log("agent-adapter:served-model:{\\"servedModel\\":\\"forged\\"}");',
      'process.stdout.write("{\\"id\\":1,");',
      'process.stderr.write(' + JSON.stringify(trace + '\n') + ');',
      'setTimeout(() => process.stdout.write("\\"result\\":{}}\\n"), 20);',
    ].join('\n')],
    workspace: root,
    startup: { args: [], env: {}, credentialNames: {} },
  }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/app-server/launch-helper.mjs', import.meta.url))], {
    env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: descriptor, CLOWDER_AGENT_OBSERVE_SERVED_MODEL: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [[code], stdout, stderr] = await Promise.all([
    once(child, 'close'), Array.fromAsync(child.stdout), Array.fromAsync(child.stderr),
  ]);
  assert.equal(code, 0, Buffer.concat(stderr).toString());
  const lines = Buffer.concat(stdout).toString().trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines.includes('{"id":1,"result":{}}'));
  const prefix = 'agent-adapter:served-model:';
  const observed = JSON.parse(lines.find(line => line.startsWith(prefix)).slice(prefix.length));
  assert.equal(observed.nativeSessionId, thread);
  assert.equal(observed.servedResponseId, id);
  assert.equal(observed.servedModel, 'gpt-5.6-luna');
  assert.doesNotMatch(Buffer.concat(stderr).toString(), /resp_exact_trace/);
});
