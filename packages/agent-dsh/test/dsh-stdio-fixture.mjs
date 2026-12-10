import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

const cwd = 'C:/synthetic-dsh-workspace';

export function dshStdioFixture({ nativeId = 'native', prepare, authorizeTurn, turnBridge, originalPreferences, methods = {} } = {}) {
  const requests = [];
  const responses = [];
  const terminated = [];
  return {
    requests, responses, terminated,
    context: {
      signal: new AbortController().signal,
      nativeRuntime: {
        async prepare(input) {
          prepare?.(input);
          return { cwd, configurationScope: 'fixture-preferences', turnBridge, originalPreferences };
        },
        authorizeTurn: authorizeTurn ?? (async () => ({ ok: true })),
        async openProcess(input) {
          assert.deepEqual(input.args, []);
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const send = (envelope) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...envelope }) + '\n');
          return {
            stdout, stderr,
            async write(bytes) {
              const request = JSON.parse(Buffer.from(bytes).toString('utf8'));
              const { method, id, params } = request;
              if (!method) {
                responses.push(request);
                return;
              }
              requests.push([method, params]);
              const reply = (result) => send({ id, result });
              const fail = (error) => send({ id, error });
              const update = (value) => send({ method: 'session/update', params: { sessionId: nativeId, update: value } });
              if (Object.hasOwn(methods, method)) return methods[method]({ id, params, reply, fail, update, send, stdout });
              if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: {} });
              if (method === 'session/resume' || method === 'session/new') return reply({ sessionId: nativeId });
              assert.fail('unexpected native RPC: ' + method);
            },
            async terminate() {
              terminated.push(input.hostSessionId);
              stdout.end();
              stderr.end();
            },
          };
        },
      },
    },
  };
}

export function textUpdate(text) {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
}
