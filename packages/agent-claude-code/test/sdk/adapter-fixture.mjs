import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startBundledClaudeSdk } from './bundled-adapter.mjs';

const fixture = process.env.CLOWDER_CLAUDE_SDK_TEST_FIXTURE ?? fileURLToPath(new URL('./stdio-fixture.cjs', import.meta.url));
const bundled = process.env.CLOWDER_CLAUDE_SDK_TEST_BUNDLE;
const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';

async function startAdapter() {
  if (bundled) return startBundledClaudeSdk(bundled);
  const sdkPath = process.env.CLOWDER_CLAUDE_SDK_TEST_ENTRY;
  const sdkUrl = sdkPath ? pathToFileURL(sdkPath).href : import.meta.resolve('@anthropic-ai/claude-agent-sdk');
  assert.equal(JSON.parse(readFileSync(new URL('./package.json', sdkUrl), 'utf8')).version, '0.3.285');
  const { query } = await import(sdkUrl);
  const { createClaudeSdkAdapter } = await import('../../src/sdk/index.mjs');
  return createClaudeSdkAdapter(query);
}

async function fixtureRuntime(t, { hold = false, firstResultError, assistantFrame } = {}) {
  const children = [];
  const submitted = Promise.withResolvers();
  const controller = new AbortController();
  t.after(() => { for (const { child } of children) child.kill(); });
  const context = {
    signal: controller.signal,
    nativeRuntime: {
      async openProcess({ hostSessionId, args }) {
        assert.equal(hostSessionId, 'host-session');
        const child = spawn(process.execPath, [fixture, ...args], { stdio: 'pipe', env: {}, windowsHide: true });
        const exited = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        });
        const record = { child, args, exitRead: false, written: [] };
        children.push(record);
        const stdout = firstResultError || assistantFrame ? (async function* () {
          let first = true;
          for await (const line of createInterface({ input: child.stdout })) {
            const frame = JSON.parse(line);
            if (firstResultError && first && frame.type === 'result') {
              first = false;
              frame.is_error = true;
              frame.terminal_reason = firstResultError;
            }
            if (frame.type === 'assistant' && assistantFrame) {
              const injected = {
                ...frame,
                ...assistantFrame,
                message: {
                  ...frame.message,
                  ...assistantFrame.message,
                  id: 'synthetic-fixture-error',
                  content: [{ type: 'text', text: 'private synthetic failure' }],
                },
              };
              yield Buffer.from(JSON.stringify(injected) + '\n');
            }
            yield Buffer.from(JSON.stringify(frame) + '\n');
          }
        })() : child.stdout;
        return {
          stdout,
          stderr: child.stderr,
          async write(chunk) {
            const payload = Buffer.from(chunk).toString('utf8');
            record.written.push(...payload.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
            if (hold && payload.startsWith('{"type":"user"')) {
              submitted.resolve();
              return;
            }
            await new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve()));
          },
          async endInput() { child.stdin.end(); },
          exit: Readable.from((async function* () {
            const result = await exited;
            record.exitRead = true;
            yield result;
          })()),
          async terminate() { child.kill(); },
        };
      },
    },
  };
  const { actions, stop } = await startAdapter();
  if (stop) t.after(stop);
  return { context, controller, submitted: submitted.promise, actions, children };
}

const open = { sessionId: 'host-session', cwd: process.cwd(), instructions: 'Fixture identity', model: 'fixture' };
const turn = { sessionId: open.sessionId, invocationId: 'turn-1', prompt: 'hello' };

export { fixtureRuntime, nativeId, open, startAdapter, turn };
