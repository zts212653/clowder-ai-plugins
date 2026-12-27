// Minimal ACP client (plays the Clowder Host) driving bin/zcode-acp.mjs over stdio.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NdjsonPeer } from '../../src/rpc.mjs';

const BIN = fileURLToPath(new URL('../../bin/zcode-acp.mjs', import.meta.url));
const ACCOUNT_HOME_PRELOAD = fileURLToPath(new URL('./account-home.mjs', import.meta.url));

/**
 * @param {object} options
 * @param {string[]} options.args bridge CLI args
 * @param {Record<string, string>} [options.env] extra env (e.g. ZCODE_ACP_API_KEY)
 * @param {(params: any) => any} [options.onPermission] returns the ACP permission response
 * @param {string} [options.accountHome] fixture standing in for the account home (test preload)
 */
export function startBridge({ args = [], env = {}, onPermission, accountHome } = {}) {
  const node = accountHome ? ['--import', ACCOUNT_HOME_PRELOAD] : [];
  const childEnv = { ...process.env, ...env, ...(accountHome ? { ZCODE_ACP_TEST_ACCOUNT_HOME: accountHome } : {}) };
  const child = spawn(process.execPath, [...node, BIN, ...args], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const updates = [];
  const permissionRequests = [];
  const listeners = new Set();
  // Writes can be held back and flushed as one chunk, so the bridge reads several
  // messages from a single stdin `data` event (e.g. a prompt and its immediate cancel).
  let held;
  const stdin = child.stdin;
  const writable = {
    get destroyed() {
      return stdin.destroyed;
    },
    get writableEnded() {
      return stdin.writableEnded;
    },
    on: (...args) => stdin.on(...args),
    write: (data) => (held ? held.push(data) > 0 : stdin.write(data)),
  };
  const peer = new NdjsonPeer({
    readable: child.stdout,
    writable,
    dialect: 'acp',
    label: 'bridge',
    idPrefix: 'host-',
    onNotification: (method, params) => {
      if (method !== 'session/update') return;
      updates.push(params);
      for (const listener of listeners) listener(params);
    },
    onRequest: async (method, params) => {
      if (method === 'session/request_permission') {
        permissionRequests.push(params);
        return onPermission ? onPermission(params) : { outcome: { outcome: 'cancelled' } };
      }
      throw Object.assign(new Error(`unexpected agent request ${method}`), { code: -32601 });
    },
  });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    peer,
    updates,
    permissionRequests,
    exited,
    stderr: () => stderr,
    request: (method, params, timeoutMs = 120_000) => peer.request(method, params, { timeoutMs }),
    notify: (method, params) => peer.notify(method, params),
    /** Run `fn` with writes held back, then send everything it wrote in one stdin write. */
    inOneWrite(fn) {
      held = [];
      try {
        return fn();
      } finally {
        const data = held.join('');
        held = undefined;
        stdin.write(data);
      }
    },
    onUpdate(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Updates for one session since index `from`, flattened to `update` objects. */
    updatesFor(sessionId, from = 0) {
      return updates.slice(from).filter((u) => u.sessionId === sessionId).map((u) => u.update);
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      const result = await exited;
      clearTimeout(timer);
      return result;
    },
  };
}

export function textOf(updates) {
  return updates
    .filter((update) => update.sessionUpdate === 'agent_message_chunk')
    .map((update) => update.content?.text ?? '')
    .join('');
}
