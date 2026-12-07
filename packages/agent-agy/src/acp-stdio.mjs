import { addAbortListener } from 'node:events';
import { PassThrough } from 'node:stream';

const encoder = new TextEncoder();

export function createAgyStdioAcp(child) {
  const pending = new Map();
  let requestId = 0;
  let nativeSessionId;
  let capabilities;
  let updates;
  let authorizePermission;
  let closed;
  let dirty = false;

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
        const { id, method, params, result, error } = JSON.parse(line);
        if (method && id !== undefined) {
          if (method === 'session/request_permission') {
            const outcome = authorizePermission && params.sessionId === nativeSessionId
              ? authorizePermission(String(id), params)
              : Promise.resolve({ outcome: 'cancelled' });
            void outcome.then(
              (decision) => write({ id, result: { outcome: decision } }),
              () => write({ id, result: { outcome: { outcome: 'cancelled' } } }),
            ).catch(close);
          } else {
            await write({ id, error: { code: -32601, message: 'Unsupported ACP method' } });
          }
        } else if (method === 'session/update') {
          if (params.sessionId === nativeSessionId) updates?.write({ kind: 'update', update: params });
        } else if (!method && pending.has(id)) {
          const response = pending.get(id);
          pending.delete(id);
          if (error) response.reject(new Error('Antigravity ACP rejected the request'));
          else response.resolve(result);
        }
      }
    }
    close(new Error('Antigravity ACP pipe closed'));
  }
  async function drainStderr() {
    for await (const _chunk of child.stderr) {
      // Drain provider diagnostics without recording arbitrary native content.
    }
  }
  void read().catch(close);
  void drainStderr().catch(close);

  const cancel = () => write({ method: 'session/cancel', params: { sessionId: nativeSessionId } });
  return {
    async open(resumeId, plan, signal) {
      capabilities = (await request('initialize', { protocolVersion: 1 }, signal)).agentCapabilities;
      const prepared = await plan(capabilities);
      const params = { cwd: prepared.cwd, mcpServers: [], _meta: prepared.meta };
      const restored = await (resumeId
        ? request(prepared.resume ? 'session/resume' : 'session/load', { ...params, sessionId: resumeId }, signal)
        : request('session/new', params, signal));
      const actual = restored?.sessionId ?? (restored && resumeId);
      if (typeof actual !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(actual) || (resumeId && actual !== resumeId))
        throw new Error('Antigravity did not confirm the expected native session');
      nativeSessionId = actual;
      const model = restored.configOptions?.find(({ id, category }) => id === 'model' || category === 'model');
      if (model?.currentValue !== prepared.model && restored.models?.currentModelId !== prepared.model) {
        if (!model?.options?.some(({ value }) => value === prepared.model))
          throw new Error('Antigravity did not advertise the saved model');
        await request('session/set_config_option', { sessionId: nativeSessionId, configId: model.id, value: prepared.model }, signal);
      }
      return nativeSessionId;
    },
    prompt({ prompt, images = [], permission }, signal) {
      signal.throwIfAborted();
      const stream = new PassThrough({ objectMode: true });
      updates = stream;
      authorizePermission = permission;
      const abort = addAbortListener(signal, () => {
        if (!dirty) {
          dirty = true;
          void cancel().catch(() => {});
        }
        stream.end({ kind: 'terminal', stopReason: 'cancelled', finalResponse: false });
      });
      void request('session/prompt', {
        sessionId: nativeSessionId, prompt: [{ type: 'text', text: prompt }, ...images],
      }, signal).then(
        (result) => stream.end({ kind: 'terminal', stopReason: result?.stopReason, finalResponse: true }),
        (error) => {
          dirty = true;
          if (!signal.aborted) stream.destroy(error);
        },
      ).finally(() => {
        abort[Symbol.dispose]();
        authorizePermission = undefined;
        updates = undefined;
      });
      return stream;
    },
    get needsReopen() {
      return dirty || Boolean(closed);
    },
    async cancel() {
      if (!updates || updates.destroyed || updates.writableEnded) return false;
      dirty = true;
      await cancel();
      return true;
    },
    async release() {
      try {
        if (nativeSessionId && capabilities?.sessionCapabilities?.close && !closed)
          await request('session/close', { sessionId: nativeSessionId }, AbortSignal.timeout(10_000));
      } finally {
        await child.terminate();
      }
    },
  };
}
