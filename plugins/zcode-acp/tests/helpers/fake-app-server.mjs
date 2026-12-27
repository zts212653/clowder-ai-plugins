#!/usr/bin/env node
// Stand-in for `zcode.cjs app-server` (used via --zcode-cli) to inject faults the real
// one does not produce on demand. Speaks the ZCode Protocol subset the bridge uses.
//   FAKE_ZCODE_FAULTS  comma list: close-error-once | crash-on-send | subscribe-error:<n> (fail the nth subscribe)
//                      | close-delay:<ms> (answer session/close late) | never-ready (no storage-ready notice,
//                      ignores a closed stdin) | hang-plugins (never answers plugins/list)
//   FAKE_ZCODE_DELTAS  JSON [[kind, delta], ...] streamed instead of the default reply
//   FAKE_ZCODE_LOG     file that receives one line per request method
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const faults = new Set((process.env.FAKE_ZCODE_FAULTS ?? '').split(',').filter(Boolean));
const closeDelay = Number([...faults].find((fault) => fault.startsWith('close-delay:'))?.split(':')[1] ?? 0);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
let sessions = 0;
let seq = 0;
let subscribes = 0;
const modes = new Map();

const snapshot = (sessionId) => ({
  protocol: { name: 'ZCode Protocol', version: 1 },
  session: { sessionId },
  settings: {
    mode: { current: modes.get(sessionId) ?? 'build' },
    model: {
      available: [{ ref: { providerId: 'zcode-acp', modelId: 'fake-model' }, label: 'fake-model' }],
      current: { providerId: 'zcode-acp', modelId: 'fake-model' },
    },
    thoughtLevel: { available: [], enabled: false },
  },
});

function event(sessionId, type, payload) {
  seq += 1;
  notify('session/event', { sessionId, seq, type, payload });
}

function handle(method, params) {
  if (process.env.FAKE_ZCODE_LOG) appendFileSync(process.env.FAKE_ZCODE_LOG, `${method}\n`);
  switch (method) {
    case 'runtime/capabilities':
      return {};
    case 'plugins/list':
      return faults.has('hang-plugins') ? new Promise(() => {}) : { plugins: [] };
    case 'session/create': {
      sessions += 1;
      return snapshot(`sess_fake_${sessions}`);
    }
    case 'session/resume':
    case 'session/read':
      return snapshot(params.sessionId);
    case 'session/subscribe':
      subscribes += 1;
      if (faults.has(`subscribe-error:${subscribes}`)) throw { code: -32603, message: 'injected subscribe failure' };
      return { sessionId: params.sessionId, eventSeq: seq, events: [] };
    case 'session/setMode':
      modes.set(params.sessionId, params.mode);
      return snapshot(params.sessionId);
    case 'session/close':
      if (faults.has('close-error-once')) {
        faults.delete('close-error-once');
        throw { code: -32603, message: 'injected close failure' };
      }
      return closeDelay ? new Promise((resolve) => setTimeout(() => resolve({ closed: true }), closeDelay)) : { closed: true };
    case 'session/stop':
      return {};
    case 'session/send': {
      if (faults.has('crash-on-send')) process.exit(3);
      const { sessionId } = params;
      setImmediate(() => {
        notify('state.updated', { type: 'state.updated', scope: 'session', sessionId, revision: seq, reason: 'prompt_started', patch: { status: 'running' } });
        const deltas = JSON.parse(process.env.FAKE_ZCODE_DELTAS ?? '[["text_delta","fake reply"]]');
        for (const [kind, delta] of deltas) event(sessionId, 'model.streaming', { kind, delta, done: false });
        event(sessionId, 'turn.completed', { response: 'fake reply', resultType: 'success' });
        notify('state.updated', { type: 'state.updated', scope: 'session', sessionId, revision: seq, reason: 'prompt_completed', patch: {} });
      });
      return { accepted: true, sessionId, stateRevision: seq };
    }
    default:
      throw { code: -32601, message: `Method not found: ${method}` };
  }
}

if (process.env.FAKE_ZCODE_LOG) appendFileSync(process.env.FAKE_ZCODE_LOG, `pid ${process.pid}\n`);
if (faults.has('never-ready')) setInterval(() => {}, 1000);
else notify('startup/storageState', { schemaVersion: 1, phase: 'ready' });
createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined || typeof message.method !== 'string') return; // responses to reverse requests
  Promise.resolve()
    .then(() => handle(message.method, message.params ?? {}))
    .then(
      (result) => send({ id: message.id, result }),
      (error) => send({ id: message.id, error: { code: error.code ?? -32603, message: error.message ?? String(error) } }),
    );
});
