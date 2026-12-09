import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { PassThrough } from 'node:stream';

const encoder = new TextEncoder();
const bridgeSettleTimeoutMs = 2_000;

function describePromptFailure({ code, data, message }) {
  const generic = { errorCode: 'dsh_prompt_rejected', errorMessage: 'DeepSeek Harness ACP request rejected' };
  if (code !== -32603) return generic;
  const detail = [data?.reason, data?.details, message].filter((value) => typeof value === 'string').join('\n');
  if (/\b(?:429|RESOURCE_EXHAUSTED|rate[ _-]?limit(?:ed|ing)?|too many requests)\b/i.test(detail))
    return { errorCode: 'dsh_prompt_rate_limited', errorMessage: 'DeepSeek Harness provider rate limit reached' };
  if (/\b(?:401|403|UNAUTHENTICATED|UNAUTHORIZED|PERMISSION_DENIED|permission denied|invalid api key)\b/i.test(detail))
    return { errorCode: 'dsh_prompt_permission_denied', errorMessage: 'DeepSeek Harness provider denied access' };
  if (/\b(?:MODEL_NOT_FOUND|MODEL_UNAVAILABLE|model not found|model unavailable|no configured model|no adapter registered for provider)\b/i.test(detail))
    return { errorCode: 'dsh_prompt_model_unavailable', errorMessage: 'DeepSeek Harness model is unavailable' };
  return generic;
}

class DshAcpError extends Error {
  constructor({ code, data, message }, confirmedEnvelope) {
    super('DeepSeek Harness ACP request rejected');
    this.code = code;
    this.data = data;
    this.confirmed = confirmedEnvelope && Number.isSafeInteger(code) && typeof message === 'string';
    if (this.confirmed) this.promptFailure = describePromptFailure({ code, data, message });
  }
}

// Never expose raw ACP errors. Desktop diagnostics can include account details or local paths.
export function dshOpenFailure(resume, error) {
  if (!resume) return { ok: false, code: 'failed', reason: 'DeepSeek Harness could not open the native session' };
  if (!(error instanceof DshAcpError) || error.code !== -32603)
    return { ok: false, code: 'resume_unavailable', reason: 'DeepSeek Harness did not open the expected native session' };
  const detail = typeof error.data?.details === 'string' ? error.data.details : '';
  const reason = [
    [/^mcp-client\([A-Za-z0-9_-]{1,32}\): initial connection or tool synchronization failed\b/, 'dsh_resume_mcp_startup: 恢复会话时工具服务启动失败，已保留原历史。'],
    [/^session "[^"\r\n]{1,128}" is already owned by an active write handle$/, 'dsh_resume_write_lease: 原会话仍有写入者，已保留原历史。'],
    [/^(EACCES|EPERM|EBUSY):/, 'dsh_resume_file_access: 无法打开原会话文件，已保留原历史。'],
    [/^no adapter registered for provider "[^"\r\n]{1,128}"$/, 'dsh_resume_provider_unavailable: 原会话所用模型提供方未在当前成员启用，已保留原历史。'],
    [/^pi-ai provider "[^"\r\n]{1,128}" has no configured model "[^"\r\n]{1,128}"$/, 'dsh_resume_model_unavailable: 原会话所用模型未在当前成员配置，已保留原历史。'],
  ].find(([pattern]) => pattern.test(detail))?.[1];
  // The exact Desktop reports missing journals as an internal error too.
  return error.data?.reason === 'session_not_found' || error.data?.details?.code === 'ENOENT'
    ? { ok: false, code: 'resume_unavailable' }
    : { ok: false, code: 'failed', reason: reason ?? 'dsh_resume_unclassified: 原会话恢复失败，已保留原历史。' };
}

export function createDshStdioAcp(child, { cwd, configurationScope, turnBridge }) {
  const pending = new Map();
  let requestId = 0;
  let nativeSessionId;
  let configOptions;
  let capabilities;
  let updates;
  let closed;
  let dirty = false;
  let inputAvailable = false;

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
        const { jsonrpc, id, method, params, result, error } = frame;
        if (method && id !== undefined) {
          if (method === 'session/request_permission') {
            const options = params.options ?? [];
            const rejected = options.find(({ kind }) => kind === 'reject_once') ??
              options.find(({ kind }) => kind === 'reject_always') ??
              options.find(({ optionId }) => optionId === 'reject');
            await write({ id, result: { outcome: rejected
              ? { outcome: 'selected', optionId: rejected.optionId }
              : { outcome: 'cancelled' } } });
          } else {
            await write({ id, error: { code: -32601, message: 'Unsupported ACP method' } });
          }
        } else if (method === 'session/update') {
          if (params.sessionId === nativeSessionId && updates?.stream.writable) {
            updates.stream.write({ kind: 'update', update: params });
          }
        } else if (method === '_clowder/turn' && inputAvailable && updates?.stream.writable && params?.sessionId === nativeSessionId &&
          Number.isSafeInteger(params.nativeTurnId) && params.nativeTurnId >= 0) {
          if (params.type === 'usage') {
            const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheCreationTokens', 'lastTurnInputTokens', 'costUsd'];
            const usage = Object.fromEntries(fields.flatMap((key) => {
              const value = params.usage?.[key];
              return (key === 'costUsd' ? Number.isFinite(value) : Number.isSafeInteger(value)) && value >= 0
                ? [[key, value]]
                : [];
            }));
            if (Object.keys(usage).length) updates.stream.write({ kind: 'dsh_turn', event: { ...params, usage } });
          } else if (params.type === 'turn_started' ||
            (params.type === 'input_read' && typeof params.deliveryId === 'string' && params.deliveryId) ||
            (params.type === 'turn_ended' && typeof params.reason === 'string')) {
            if (params.type === 'turn_started') updates.nativeTurnId ??= params.nativeTurnId;
            updates.stream.write({ kind: 'dsh_turn', event: params });
            if (params.type === 'turn_ended' && params.nativeTurnId === updates.nativeTurnId) updates.ended.resolve();
          }
        } else if (!method && pending.has(id)) {
          const response = pending.get(id);
          pending.delete(id);
          if (error) {
            const confirmed = jsonrpc === '2.0' &&
              !Object.hasOwn(frame, 'method') && !Object.hasOwn(frame, 'params') && !Object.hasOwn(frame, 'result');
            response.reject(new DshAcpError(error, confirmed));
          } else response.resolve(result);
        }
      }
    }
    close(new Error('DeepSeek Harness ACP pipe closed'));
  }
  async function drainStderr() {
    for await (const _chunk of child.stderr) {
      // Drain provider diagnostics without recording arbitrary native content.
    }
  }
  void read().catch(close);
  void drainStderr().catch(close);

  const configuration = () => ({
    nativeSessionId,
    preferenceScope: createHash('sha256').update(JSON.stringify([configurationScope, nativeSessionId])).digest('hex'),
    configOptions,
  });
  const cancel = () => write({ method: 'session/cancel', params: { sessionId: nativeSessionId } });
  return {
    async open(resumeNativeSessionId, signal) {
      capabilities = (await request('initialize', { protocolVersion: 1 }, signal)).agentCapabilities;
      if (turnBridge) {
        const bridge = await request('_clowder/hello', { protocol: 1 }, AbortSignal.any([signal, AbortSignal.timeout(2_000)]))
          .catch(() => undefined);
        signal.throwIfAborted();
        inputAvailable = bridge?.protocol === 1 && bridge.bridge === 'cat-cafe-dsh-turn' &&
          bridge.steer === true && bridge.nativeTurns === true;
      }
      const options = { cwd, mcpServers: [] };
      const restored = await (resumeNativeSessionId
        ? request('session/resume', { ...options, sessionId: resumeNativeSessionId }, signal)
        : request('session/new', options, signal));
      signal.throwIfAborted();
      const actual = restored?.sessionId ?? (restored && resumeNativeSessionId);
      if (typeof actual !== 'string' || !actual || (resumeNativeSessionId && actual !== resumeNativeSessionId))
        throw new Error('DeepSeek Harness did not confirm the expected native session');
      nativeSessionId = actual;
      configOptions = restored.configOptions;
      return nativeSessionId;
    },
    get inputAvailable() {
      return inputAvailable;
    },
    input({ nativeTurnId, deliveryId, text }, signal) {
      return request('_clowder/turn/steer', {
        sessionId: nativeSessionId, expectedTurn: nativeTurnId, deliveryId, text,
      }, AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
    },
    inspectInput({ deliveryId }, signal) {
      return request('_clowder/turn/status', { sessionId: nativeSessionId, deliveryId },
        AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
    },
    readConfiguration() {
      return configuration();
    },
    async setConfiguration({ configId, value }, signal) {
      const result = await request('session/set_config_option', { sessionId: nativeSessionId, configId, value }, signal);
      if (Array.isArray(result?.configOptions)) configOptions = result.configOptions;
      return { ...configuration(), configOptions: result?.configOptions };
    },
    prompt({ prompt }, signal) {
      signal.throwIfAborted();
      const stream = new PassThrough({ objectMode: true });
      const turn = { stream, nativeTurnId: undefined, ended: Promise.withResolvers() };
      updates = turn;
      const abort = addAbortListener(signal, () => {
        if (!dirty) {
          dirty = true;
          void cancel().catch(() => {});
        }
        stream.end({ kind: 'terminal', stopReason: 'cancelled', finalResponse: false });
        turn.ended.resolve();
      });
      void request('session/prompt', {
        sessionId: nativeSessionId, prompt: [{ type: 'text', text: prompt }],
      }, signal).then(
        async (result) => {
          if (result?.stopReason === 'end_turn' && turn.nativeTurnId !== undefined && !signal.aborted) {
            // The bridge may send its final usage and delivery receipts after the prompt response.
            const timer = setTimeout(turn.ended.resolve, bridgeSettleTimeoutMs);
            await turn.ended.promise;
            clearTimeout(timer);
          }
          if (!stream.writableEnded) {
            stream.end({ kind: 'terminal', stopReason: result?.stopReason, finalResponse: true, usage: result?.usage });
          }
        },
        (error) => {
          dirty = true;
          if (signal.aborted) return;
          if (error instanceof DshAcpError && error.promptFailure) {
            stream.end({ kind: 'terminal', finalResponse: true, ...error.promptFailure });
          } else {
            stream.destroy(error);
          }
        },
      ).finally(() => {
        abort[Symbol.dispose]();
        updates = undefined;
      });
      return stream;
    },
    get needsReopen() {
      return dirty || Boolean(closed);
    },
    async cancel() {
      if (!updates || updates.stream.destroyed || updates.stream.writableEnded) return false;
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
