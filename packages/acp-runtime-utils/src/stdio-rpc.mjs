import { addAbortListener } from 'node:events';

const encoder = new TextEncoder();

export function createAcpStdioRpc(child, { onPermission, onNotification, requestError, closedMessage }) {
  const pending = new Map();
  let requestId = 0;
  let closed;

  const write = (payload) => child.write(encoder.encode(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n'));
  function close(error) {
    closed ??= error;
    for (const request of pending.values()) request.reject(closed);
    pending.clear();
  }
  function request(method, params, signal) {
    if (closed) return Promise.reject(closed);
    signal?.throwIfAborted();
    const id = ++requestId;
    const response = Promise.withResolvers();
    pending.set(id, response);
    const abort = signal && addAbortListener(signal, () => {
      if (pending.delete(id)) response.reject(signal.reason);
    });
    void write({ id, method, params }).catch((error) => {
      if (pending.delete(id)) response.reject(error);
    });
    return response.promise.finally(() => abort?.[Symbol.dispose]());
  }
  async function read() {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        const { id, method, params, result, error } = frame;
        if (method && id !== undefined) {
          if (method === 'session/request_permission') {
            await onPermission(id, params, (outcome) => write({ id, result: { outcome } }), close);
          } else {
            await write({ id, error: { code: -32601, message: 'Unsupported ACP method' } });
          }
        } else if (method) {
          onNotification(method, params);
        } else if (pending.has(id)) {
          const response = pending.get(id);
          pending.delete(id);
          if (error) {
            const confirmed = frame.jsonrpc === '2.0' &&
              !Object.hasOwn(frame, 'method') && !Object.hasOwn(frame, 'params') && !Object.hasOwn(frame, 'result');
            response.reject(requestError(error, confirmed));
          } else {
            response.resolve(result);
          }
        }
      }
    }
    close(new Error(closedMessage));
  }
  async function drainStderr() {
    for await (const _chunk of child.stderr) {
      // Drain diagnostics without retaining arbitrary native content.
    }
  }
  void read().catch(close);
  void drainStderr().catch(close);

  return { write, request, get closed() { return closed; } };
}
