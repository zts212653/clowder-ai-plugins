import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAcpStdioRpc } from '../../acp-runtime-utils/src/stdio-rpc.mjs';
import { isAcpTokenCount } from '../../acp-runtime-utils/src/usage.mjs';

const bridgeSettleTimeoutMs = 2_000;

function describePromptFailure({ code, data, message }) {
  const generic = { errorCode: 'dsh_prompt_rejected', errorMessage: 'DeepSeek Harness ACP request rejected' };
  if (code === -32000)
    return { errorCode: 'model_capacity', errorMessage: 'DeepSeek Harness provider capacity is temporarily unavailable' };
  if (code !== -32603) return generic;

  const missing =
    /llm-pi-ai:\s*no credential for provider route\s+"([^"\r\n]+)"[\s\S]*?resolves\s+([A-Za-z_][A-Za-z0-9_]*)\s*,\s*which is not set/i.exec(message) ??
    /llm-deepseek:\s*no API key for provider route\s+"([^"\r\n]+)"[\s\S]*?store\s+([A-Za-z_][A-Za-z0-9_]*)\s+through the credentials service/i.exec(message);
  if (missing) {
    const [, route, reference] = missing;
    const safeRoute =
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(route) &&
      !/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)/i.test(route);
    const safeRef = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(reference) && !/^(?:gh[pousr]_|github_pat_|AIza|AKIA)/i.test(reference);
    return {
      errorCode: 'credential_missing',
      errorMessage:
        'credential_missing: DeepSeek Harness 当前路由' + (safeRoute ? '「' + route + '」' : '') +
        '缺少凭据引用名称' + (safeRef ? '「' + reference + '」' : '') +
        '。请检查当前 DSH profile 的 apiKeyEnv 和原生凭据服务。引用名称并非密钥正文。',
    };
  }
  if (/\b(?:provider|model)\s+capacity\b/i.test(message))
    return { errorCode: 'model_capacity', errorMessage: 'DeepSeek Harness provider capacity is temporarily unavailable' };
  if (/\bMCP (?:server|client|request)\b/i.test(message))
    return { errorCode: 'mcp_pollution', errorMessage: 'DeepSeek Harness 工具调用异常（MCP 服务端错误）。' };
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
  // Only the Host may decide whether to reopen with history or require an exact resume.
  if (/^no adapter registered for provider "[^"\r\n]{1,128}"$/.test(detail))
    return {
      ok: false,
      code: 'resume_unavailable',
      reason: 'dsh_resume_provider_unavailable: 原会话的模型提供方已停用。请恢复原提供方，或归档该成员的旧会话后重新发送。历史已保留。',
    };
  if (/^pi-ai provider "[^"\r\n]{1,128}" has no configured model "[^"\r\n]{1,128}"$/.test(detail))
    return {
      ok: false,
      code: 'resume_unavailable',
      reason: 'dsh_resume_model_unavailable: 原会话的模型已不可用。请恢复原模型，或归档该成员的旧会话后重新发送。历史已保留。',
    };
  const reason = [
    [/^mcp-client\([A-Za-z0-9_-]{1,32}\): initial connection or tool synchronization failed\b/, 'dsh_resume_mcp_startup: 恢复会话时工具服务启动失败，已保留原历史。'],
    [/^session "[^"\r\n]{1,128}" is already owned by an active write handle$/, 'dsh_resume_write_lease: 原会话仍有写入者，已保留原历史。'],
    [/^(EACCES|EPERM|EBUSY):/, 'dsh_resume_file_access: 无法打开原会话文件，已保留原历史。'],
  ].find(([pattern]) => pattern.test(detail))?.[1];
  // The exact Desktop reports missing journals as an internal error too.
  return error.data?.reason === 'session_not_found' || error.data?.details?.code === 'ENOENT'
    ? { ok: false, code: 'resume_unavailable' }
    : { ok: false, code: 'failed', reason: reason ?? 'dsh_resume_unclassified: 原会话恢复失败，已保留原历史。' };
}

export function createDshStdioAcp(child, {
  cwd, configurationScope, turnBridge, originalPreferences, mcpServers = [], onPermission, promptContent,
}) {
  let nativeSessionId;
  let configOptions;
  let capabilities;
  let updates;
  let dirty = false;
  let inputAvailable = false;
  let admittedServers = [];

  const rpc = createAcpStdioRpc(child, {
    closedMessage: 'DeepSeek Harness ACP pipe closed',
    requestError: (error, confirmed) => new DshAcpError(error, confirmed),
    onPermission(_id, params, respond) {
      if (onPermission && updates?.stream.writable && params.sessionId === nativeSessionId) {
        void onPermission(params).then(respond, () => respond({ outcome: 'cancelled' })).catch(() => {});
        return;
      }
      const options = params.options ?? [];
      const rejected = options.find(({ kind }) => kind === 'reject_once') ??
        options.find(({ kind }) => kind === 'reject_always') ??
        options.find(({ optionId }) => optionId === 'reject');
      return respond(rejected ? { outcome: 'selected', optionId: rejected.optionId } : { outcome: 'cancelled' });
    },
    onNotification(method, params) {
      if (method === 'session/update' && params.sessionId === nativeSessionId && updates?.stream.writable) {
        updates.stream.write({ kind: 'update', update: params });
      } else if (method === '_clowder/turn' && inputAvailable && updates?.stream.writable &&
        params?.sessionId === nativeSessionId && isAcpTokenCount(params.nativeTurnId)) {
        if (params.type === 'usage') {
          const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheCreationTokens', 'lastTurnInputTokens', 'costUsd'];
          const usage = Object.fromEntries(fields.flatMap((key) => {
            const value = params.usage?.[key];
            return (key === 'costUsd' ? Number.isFinite(value) && value >= 0 : isAcpTokenCount(value))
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
      }
    },
  });
  const { write, request } = rpc;

  const configuration = () => ({
    nativeSessionId,
    preferenceScope: createHash('sha256').update(JSON.stringify([configurationScope, nativeSessionId])).digest('hex'),
    configOptions,
    originalPreferences,
  });
  const cancel = () => write({ method: 'session/cancel', params: { sessionId: nativeSessionId } });
  return {
    async listSessions(cursor, signal) {
      capabilities ??= (await request('initialize', { protocolVersion: 1 }, signal)).agentCapabilities;
      if (!capabilities?.sessionCapabilities?.list) throw new Error('DeepSeek Harness session inventory is unavailable');
      return request('session/list', { cwd, ...(cursor && { cursor }) }, signal);
    },
    async open(resumeNativeSessionId, signal) {
      capabilities = (await request('initialize', { protocolVersion: 1 }, signal)).agentCapabilities;
      if (turnBridge) {
        const bridge = await request('_clowder/hello', { protocol: 1 }, AbortSignal.any([signal, AbortSignal.timeout(2_000)]))
          .catch(() => undefined);
        signal.throwIfAborted();
        inputAvailable = bridge?.protocol === 1 && bridge.bridge === 'cat-cafe-dsh-turn' &&
          bridge.steer === true && bridge.nativeTurns === true;
      }
      const options = {
        cwd,
        mcpServers: mcpServers.filter(({ type }) =>
          !type || type === 'stdio' || capabilities?.mcpCapabilities?.[type] === true),
      };
      admittedServers = options.mcpServers.map(({ name }) => name);
      const restored = await (resumeNativeSessionId
        ? request(capabilities?.loadSession && !capabilities?.sessionCapabilities?.resume ? 'session/load' : 'session/resume', { ...options, sessionId: resumeNativeSessionId }, signal)
        : request('session/new', options, signal));
      signal.throwIfAborted();
      const actual = restored?.sessionId ?? (restored && resumeNativeSessionId);
      if (typeof actual !== 'string' || !actual || (resumeNativeSessionId && actual !== resumeNativeSessionId))
        throw new Error('DeepSeek Harness did not confirm the expected native session');
      nativeSessionId = actual;
      configOptions = restored.configOptions;
      return nativeSessionId;
    },
    get declaredServerNames() { return admittedServers; },
    get acceptsImages() { return capabilities?.promptCapabilities?.image === true; },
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
        sessionId: nativeSessionId, prompt: promptContent ? promptContent(prompt) : [{ type: 'text', text: prompt }],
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
      return dirty || Boolean(rpc.closed);
    },
    async cancel() {
      if (!updates || updates.stream.destroyed || updates.stream.writableEnded) return false;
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
