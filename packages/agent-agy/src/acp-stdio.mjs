import { addAbortListener } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAcpStdioRpc } from '../../acp-runtime-utils/src/stdio-rpc.mjs';

export function createAgyStdioAcp(child) {
  let nativeSessionId;
  let capabilities;
  let updates;
  let authorizePermission;
  let dirty = false;

  const rpc = createAcpStdioRpc(child, {
    closedMessage: 'Antigravity ACP pipe closed',
    requestError: () => new Error('Antigravity ACP rejected the request'),
    onPermission(id, params, respond, close) {
      const outcome = authorizePermission && params.sessionId === nativeSessionId
        ? authorizePermission(String(id), params)
        : Promise.resolve({ outcome: 'cancelled' });
      void outcome.then(respond, () => respond({ outcome: 'cancelled' })).catch(close);
    },
    onNotification(method, params) {
      if (method === 'session/update' && params.sessionId === nativeSessionId) {
        updates?.write({ kind: 'update', update: params });
      }
    },
  });
  const { write, request } = rpc;

  const cancel = () => write({ method: 'session/cancel', params: { sessionId: nativeSessionId } });
  return {
    async open(resumeId, plan, signal) {
      capabilities = (await request('initialize', { protocolVersion: 1 }, signal)).agentCapabilities;
      const prepared = await plan(capabilities);
      const params = { cwd: prepared.cwd, mcpServers: prepared.mcpServers ?? [], _meta: prepared.meta };
      const restored = await (resumeId
        ? request(prepared.resume ? 'session/resume' : 'session/load', { ...params, sessionId: resumeId }, signal)
        : request('session/new', params, signal));
      const actual = restored?.sessionId ?? (restored && resumeId);
      if (typeof actual !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(actual) || (resumeId && actual !== resumeId))
        throw new Error('Antigravity did not confirm the expected native session');
      nativeSessionId = actual;
      const model = restored.configOptions?.find(({ id, category }) => id === 'model' || category === 'model');
      if (prepared.model && model?.currentValue !== prepared.model && restored.models?.currentModelId !== prepared.model) {
        if (!model?.options?.some(({ value }) => value === prepared.model))
          throw new Error('Antigravity did not advertise the saved model');
        await request('session/set_config_option', { sessionId: nativeSessionId, configId: model.id, value: prepared.model }, signal);
      }
      return nativeSessionId;
    },
    async list(cwd, cursor, signal) {
      capabilities ??= (await request('initialize', { protocolVersion: 1 }, signal)).agentCapabilities;
      if (!capabilities?.sessionCapabilities?.list) throw new Error('Antigravity ACP session listing unavailable');
      return request('session/list', { cwd, ...(cursor && { cursor }) }, signal);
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
      return dirty || Boolean(rpc.closed);
    },
    async cancel() {
      if (!updates || updates.destroyed || updates.writableEnded) return false;
      dirty = true;
      await cancel();
      return true;
    },
    async release() {
      try {
        if (nativeSessionId && capabilities?.sessionCapabilities?.close && !rpc.closed)
          await request('session/close', { sessionId: nativeSessionId }, AbortSignal.timeout(10_000));
      } finally {
        await child.terminate();
      }
    },
  };
}
