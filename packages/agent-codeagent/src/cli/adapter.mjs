import { addAbortListener } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { readNdjson } from '../../../acp-runtime-utils/src/ndjson.mjs';

const unavailable = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const KNOWN_RESULT_ERRORS = new Set([
  'error_max_turns',
  'error_max_budget_usd',
  'error_during_execution',
  'error_max_structured_output_retries',
]);
// CodeAgent prints user-extension/npm startup diagnostics when a cached extension cannot be
// resolved. They are operator evidence, not assistant prose, and must never reach the turn.
// Keep the npm prefix and require a line boundary: an ordinary Chinese answer may legitimately
// discuss «npm 插件加载失败时…».
const EXTENSION_DIAGNOSTIC = /^\s*npm\s*(?:插件|扩展)\s*(?:下载|加载|安装)\s*(中|失败)(?=\s|[:：]|$)/i;
// Only explicit progress/failure forms are diagnostics. Successful `loaded`/`installed` status
// and prose that merely mentions `npm plugin download` stay in the turn.
const EXTENSION_DIAGNOSTIC_EN =
  /^\s*npm\s+(?:plugin|extension)\s+(?:(?:download|load|install)(?:ing)?\s+failed|downloading|loading|installing)(?=\s|[:：]|$)/i;
// npm prints machine diagnostics with `npm ERR!` (older) or `npm error` (newer). A Chinese
// sentence that starts with the same prefix is ordinary prose explaining npm output and stays
// in the turn.
const NPM_ERROR_LINE = /^\s*npm\s+(?:err!|error)(?=\s|[:：]|$)/i;
const CJK_TEXT = /[\u3400-\u9fff]/;
// A path or registry URL takes priority over the prose exemption, including localized paths.
const NPM_MACHINE_TARGET = /[A-Za-z]:[\\/]|https?:\/\/|[\\/](?:npm-cache|_logs|\.npm)[\\/]/i;
// An explanation may quote the prefix and error code (`npm error code E401 means …`). npm prints
// the bare code alone, so trailing prose is the operator-visible explanation, not the receipt.
const NPM_CODE_EXPLANATION = /^\s*npm\s+(?:err!|error)\s+code\s+\S+\s+\S/i;
// Continuation noise that npm emits on the lines after a failed extension download. Stack
// frames, npm logs and node_modules paths are operator evidence and must not reach the turn
// either. npm-prefixed prose is deliberately not listed here; NPM_ERROR_LINE decides that.
const EXTENSION_NOISE =
  /^(?:\s*(?:authentication required\b|e?40[13]\b|unauthorized\b|at\s+\S|(?:error|typeerror|rangeerror|syntaxerror|aggregateerror)\b)|.*(?:node_modules|[\\/]\.npm[\\/]|[\\/](?:npm-cache|_logs)[\\/]).*)/i;
const EXTENSION_STARTUP_MESSAGE =
  'CodeAgent 启动时未能加载本地扩展，尚未收到模型回复。请确认客户端扩展可用后重试。';
const EXTENSION_TURN_MESSAGE =
  'CodeAgent 扩展未能加载，本轮没有正常完成。请确认客户端扩展可用后重试。';
// A real login failure asks the user to run `codeagent auth login` (or the
// `codeagentcli` entry point). Authentication wording alone is also printed by
// npm/extension failures, and a bare nonzero exit carries no evidence at all,
// so the explicit login command and an authentication signal must both appear.
const AUTH_LOGIN_COMMAND =
  /(?:^|[^A-Za-z0-9_-])(?:codeagentcli|codeagent)(?:\.exe)?\s+auth\s+login(?:[^A-Za-z0-9_-]|$)/i;
const AUTH_LOGIN_HINT =
  /(?:(?:authentication|login|auth)\s+(?:is\s+)?required|not\s+(?:logged|signed)\s+in|(?:login|session|authentication|token)\s+(?:has\s+)?expired|unauthori[sz]ed|credentials?\s+(?:are\s+)?(?:missing|invalid|expired)|please\s+(?:log|sign)\s+in|please\s+(?:run|execute)\b[\s\S]{0,80}\bauth\s+login)/i;
// A strict structured `loggedIn:false` receipt is the CLI's own login verdict.
const AUTH_LOGGED_OUT_JSON = /"loggedIn"\s*:\s*false\b/;
const NOT_LOGGED_IN_CODE = 'codeagent_not_logged_in';
const NOT_LOGGED_IN_MESSAGE =
  'CodeAgent 未登录：请在命令行执行 codeagent auth login 完成登录后重试。';
const AUTH_UNCONFIRMED_MESSAGE =
  'CodeAgent 返回了认证相关错误，但未确认客户端登录状态。请检查客户端状态后重试。';
// A department policy refusal is not a login, extension or generic exit failure. Keep the
// classification bounded to the explicit policy wording so ordinary model prose stays a reply.
const EXTERNAL_MODEL_BLOCKED_CODE = 'codeagent_external_model_blocked';
const EXTERNAL_MODEL_BLOCKED_MESSAGE =
  '当前外部模型不可用：部门已启用外部模型管控。请改用部门允许的内部模型，或联系管理员。';
const EXTERNAL_MODEL_POLICY = /部门[^\n]{0,40}外部模型管控/;
const EXTERNAL_MODEL_UNAVAILABLE = /外部模型不可用/;

// A lone authentication word is not enough to prove a login failure, but it is still
// operator-only evidence: keep the raw wording out of the turn and only report a
// neutral classification until the explicit auth-login confirmation is present.
function sanitizeFailureText(text) {
  const value = String(text ?? '');
  return AUTH_LOGIN_HINT.test(stripVTControlCharacters(value)) ? AUTH_UNCONFIRMED_MESSAGE : value;
}

export function authLoginRequired(text) {
  const value = stripVTControlCharacters(String(text ?? ''));
  if (AUTH_LOGGED_OUT_JSON.test(value)) return true;
  return AUTH_LOGIN_COMMAND.test(value) && AUTH_LOGIN_HINT.test(value);
}

/** True only for the explicit department external-model policy refusal. */
export function externalModelBlocked(text) {
  const value = stripVTControlCharacters(String(text ?? ''));
  return EXTERNAL_MODEL_POLICY.test(value) && EXTERNAL_MODEL_UNAVAILABLE.test(value);
}

export function extensionDiagnostic(text) {
  const line = String(text ?? '').trim();
  if (!line) return '';
  if (
    NPM_ERROR_LINE.test(line) &&
    // A machine path/URL wins over the prose exemption below, so a Chinese log path cannot leak.
    (NPM_MACHINE_TARGET.test(line) || (!CJK_TEXT.test(line) && !NPM_CODE_EXPLANATION.test(line)))
  ) {
    return 'failed';
  }
  const zh = EXTENSION_DIAGNOSTIC.exec(line);
  if (zh) return zh[1] === '中' ? 'loading' : 'failed';
  const en = EXTENSION_DIAGNOSTIC_EN.exec(line);
  if (en) return /\bfailed\b/i.test(en[0]) ? 'failed' : 'loading';
  return '';
}

/** Remove known diagnostic lines while keeping any ordinary answer text from the same result. */
export function stripExtensionDiagnostics(text) {
  let failed = false;
  const lines = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const kind = extensionDiagnostic(line);
    if (kind) {
      if (kind === 'failed') failed = true;
      continue;
    }
    if (failed && EXTENSION_NOISE.test(line.trim())) continue;
    lines.push(line);
  }
  return { failed, text: lines.join('\n') };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function cliUsage(terminal) {
  const raw = terminal?.usage;
  if (!raw || typeof raw !== 'object') return undefined;
  const counts = {};
  const set = (key, value) => {
    if (value !== undefined) counts[key] = value;
  };
  const input = tokenCount(raw.input_tokens);
  const cacheRead = tokenCount(raw.cache_read_input_tokens);
  const cacheCreation = tokenCount(raw.cache_creation_input_tokens);
  if (input !== undefined || cacheRead !== undefined || cacheCreation !== undefined) {
    counts.inputTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0);
    counts.lastTurnInputTokens = counts.inputTokens;
  }
  set('outputTokens', tokenCount(raw.output_tokens));
  set('cacheReadTokens', cacheRead);
  set('cacheCreationTokens', cacheCreation);
  set('numTurns', tokenCount(terminal?.num_turns));
  return Object.keys(counts).length ? counts : undefined;
}

const DIAGNOSTIC_TAIL_CHARS = 16 * 1024;

function drain(stream, onText) {
  return (async () => {
    stream.setEncoding?.('utf8');
    for await (const chunk of stream) {
      if (!onText) continue;
      const text =
        typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      onText(text);
    }
  })();
}

function appendDiagnosticTail(current, text) {
  const next = current + text;
  return next.length > DIAGNOSTIC_TAIL_CHARS ? next.slice(-DIAGNOSTIC_TAIL_CHARS) : next;
}

/**
 * Read a bounded helper run and return its NDJSON frames. The helper writes one frame per line;
 * the process must exit cleanly so a half-written run is never treated as a report.
 */
async function readHelperFrames(runtime, sessionId, planId, signal) {
  const child = await runtime.openProcess({ hostSessionId: sessionId, planId }, signal);
  const stderr = drain(child.stderr);
  void stderr.catch(() => {});
  try {
    await child.endInput();
    const frames = [];
    for await (const frame of readNdjson(child.stdout)) frames.push(frame);
    const [exits] = await Promise.all([Array.fromAsync(child.exit), stderr]);
    signal?.throwIfAborted();
    if (exits.length !== 1 || exits[0].code !== 0 || exits[0].signal !== null) {
      throw new Error(`CodeAgent helper (${planId}) failed`);
    }
    return frames;
  } finally {
    await Promise.resolve(child.terminate?.()).catch(() => {});
  }
}

function nativeSessionIdOf(frames) {
  const binding = frames.find((frame) => frame?.event === 'binding');
  return typeof binding?.nativeSessionId === 'string' ? binding.nativeSessionId : '';
}

function failureOf(frames) {
  return frames.find((frame) => frame?.event === 'failure');
}

function failureNotice(frame, initialized) {
  const raw = String(frame?.message || frame?.reason || '');
  if (externalModelBlocked(raw)) {
    return { code: EXTERNAL_MODEL_BLOCKED_CODE, message: EXTERNAL_MODEL_BLOCKED_MESSAGE };
  }
  if (authLoginRequired(raw)) {
    return { code: NOT_LOGGED_IN_CODE, message: NOT_LOGGED_IN_MESSAGE };
  }
  if (stripExtensionDiagnostics(raw).failed) {
    return {
      code: 'codeagent_extension_unavailable',
      message: initialized ? EXTENSION_TURN_MESSAGE : EXTENSION_STARTUP_MESSAGE,
    };
  }
  return {
    code: frame?.code || 'codeagent_cli_failed',
    message: sanitizeFailureText(raw.trim()) || 'CodeAgent CLI 调用失败。',
  };
}

function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      let controlSeq = 0;

      return {
        actions: {
          describe: () => ({ title: 'CodeAgent CLI' }),
          async detect(_input, context) {
            const runtime = context?.nativeRuntime;
            if (runtime?.openProcess) {
              const frames = await readHelperFrames(runtime, 'detect', 'cli-detect', context.signal).catch(() => null);
              if (frames?.length === 1) return frames[0];
            }
            return (await runtime?.inspect?.(context.signal)) ?? unavailable;
          },
          async catalog(_input, context) {
            const runtime = context?.nativeRuntime;
            if (runtime?.openProcess) {
              const frames = await readHelperFrames(runtime, 'catalog', 'cli-catalog', context.signal).catch(() => null);
              if (frames?.length === 1) return frames[0];
            }
            if (runtime?.readCatalog) {
              const { models: rows } = await runtime.readCatalog(context.signal);
              const models = rows.map(({ id }) => ({ value: id, label: id }));
              return { status: models.length ? 'live' : 'unavailable', models };
            }
            return { status: 'unavailable', models: [] };
          },
          async listLocalSessions({ sessionId, limit }, { nativeRuntime, signal }) {
            if (nativeRuntime?.openProcess) {
              const frames = await readHelperFrames(nativeRuntime, sessionId, 'local-history-list', signal);
              const [row] = frames;
              if (!row) throw new Error('CodeAgent native history unavailable');
              return row;
            }
            if (!nativeRuntime?.localSessions?.list) throw new Error('CodeAgent native history unavailable');
            return nativeRuntime.localSessions.list(limit, signal);
          },
          async inspectLocalSession({ sessionId }, { nativeRuntime, signal }) {
            if (nativeRuntime?.openProcess) {
              const frames = await readHelperFrames(nativeRuntime, sessionId, 'local-history-inspect', signal);
              const [row] = frames;
              if (!row) throw new Error('CodeAgent native history unavailable');
              return row;
            }
            if (!nativeRuntime?.localSessions?.inspect) throw new Error('CodeAgent native history unavailable');
            return nativeRuntime.localSessions.inspect(sessionId, signal);
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess) return { ok: false, code: 'failed', reason: unavailable.reason };
            if (!input.instructions.trim()) {
              return { ok: false, code: 'failed', reason: 'CodeAgent identity is empty' };
            }
            const expected = input.resume?.nativeSessionId;
            if (expected !== undefined && !SESSION_ID_RE.test(String(expected))) {
              return { ok: false, code: 'resume_unavailable', reason: 'Invalid CodeAgent session ID' };
            }
            const prepared = (await runtime.prepare?.({
              hostSessionId: input.sessionId,
              resumeNativeSessionId: expected,
              instructions: input.instructions,
            }, context.signal)) ?? {};
            const planId = prepared.readOnly ? 'cli-open-read-only' : 'cli-open';
            let frames;
            try {
              frames = await readHelperFrames(runtime, input.sessionId, planId, context.signal);
            } catch (error) {
              if (context.signal?.aborted) throw error;
              // A helper that cannot start has no transcript to inspect. Keep the raw exception
              // (and any path it carries) on the Host side.
              return {
                ok: false,
                code: expected ? 'resume_unavailable' : 'failed',
                reason: 'CodeAgent session identity unavailable',
              };
            }
            const failure = failureOf(frames);
            if (failure) {
              const failureText = String(failure.reason || failure.message || '');
              if (authLoginRequired(failureText)) {
                return { ok: false, code: NOT_LOGGED_IN_CODE, reason: NOT_LOGGED_IN_MESSAGE };
              }
              return {
                ok: false,
                code: expected ? 'resume_unavailable' : failure.code || 'failed',
                reason: stripExtensionDiagnostics(failureText).failed
                  ? EXTENSION_STARTUP_MESSAGE
                  : sanitizeFailureText(failure.reason) || 'CodeAgent session identity unavailable',
              };
            }
            if (expected) {
              if (nativeSessionIdOf(frames) !== expected) {
                return { ok: false, code: 'resume_unavailable', reason: '原 CodeAgent 会话不可用，历史已保留。' };
              }
            } else if (!frames.some((frame) => frame?.event === 'ready')) {
              return { ok: false, code: 'failed', reason: 'CodeAgent session identity unavailable' };
            }
            sessions.set(input.sessionId, { nativeSessionId: expected });
            return {
              ok: true,
              binding: expected
                ? { state: 'bound', nativeSessionId: expected }
                : { state: 'pending_first_input' },
            };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!session || !runtime?.openProcess || turns.has(input.sessionId)) {
              throw new Error('CodeAgent session unavailable');
            }
            const controller = new AbortController();
            const signal = context.signal
              ? AbortSignal.any([context.signal, controller.signal])
              : controller.signal;
            const prepared = (await runtime.prepare?.({ hostSessionId: input.sessionId }, signal)) ?? {};
            const planId = prepared.readOnly ? 'cli-turn-read-only' : 'cli-turn';
            const turn = { invocationId: input.invocationId, controller, child: undefined };
            turns.set(input.sessionId, turn);
            const cancelListener = addAbortListener(signal, () => {
              void Promise.resolve(turn.child?.terminate?.()).catch(() => {});
            });

            let initialized = false;
            let preparedSeen = false;
            let emittedText = false;
            const legacyOutput = [];
            let extensionFailed = false;
            let authRequired = false;
            let modelBlocked = false;
            let diagnosticTail = '';
            let plainTail = '';
            let pendingError;
            let terminal;
            let errorCode;
            let activeMessageId;
            const streamedText = new Map();
            const toolCalls = new Set();
            const toolResults = new Set();
            let child;
            const typedError = (code, message) => ({
              type: 'error',
              code,
              disposition: 'terminal',
              message,
            });
            const preferredError = (error) => {
              if (modelBlocked) {
                errorCode = EXTERNAL_MODEL_BLOCKED_CODE;
                return typedError(EXTERNAL_MODEL_BLOCKED_CODE, EXTERNAL_MODEL_BLOCKED_MESSAGE);
              }
              if (authRequired) {
                errorCode = NOT_LOGGED_IN_CODE;
                return typedError(NOT_LOGGED_IN_CODE, NOT_LOGGED_IN_MESSAGE);
              }
              return error;
            };

            try {
              child = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, signal);
              turn.child = child;
              const stderr = drain(child.stderr, (text) => {
                // The real CLI may print the login diagnostic only on stderr, possibly split
                // across chunks. Keep a bounded tail and never forward the raw text.
                diagnosticTail = appendDiagnosticTail(diagnosticTail, text);
                if (authLoginRequired(diagnosticTail)) authRequired = true;
                if (externalModelBlocked(diagnosticTail)) modelBlocked = true;
              });
              void stderr.catch(() => {});

              for await (const frame of readNdjson(child.stdout)) {
                signal.throwIfAborted();
                if (frame?.event === 'failure') {
                  const failure = failureNotice(frame, initialized);
                  yield {
                    type: 'error',
                    code: failure.code,
                    message: failure.message,
                    disposition: 'terminal',
                  };
                  yield { type: 'done', outcome: 'failed', errorCode: failure.code };
                  return;
                }
                if (frame?.event === 'prepared') {
                  if (!runtime.recordPreparedInput || !child.writeFrozenInput) {
                    throw new Error('CodeAgent did not prepare its native input');
                  }
                  await runtime.recordPreparedInput(
                    {
                      ...(frame.nativeInstructions !== undefined
                        ? { nativeInstructions: frame.nativeInstructions }
                        : {}),
                      ...(frame.appendInstructions ? { appendInstructions: frame.appendInstructions } : {}),
                      ...(frame.promptSuffix ? { promptSuffix: frame.promptSuffix } : {}),
                      declaredServerNames: frame.declaredServerNames ?? [],
                    },
                    signal,
                  );
                  await child.writeFrozenInput();
                  await child.endInput?.();
                  preparedSeen = true;
                  continue;
                }
                if (!preparedSeen) continue;
                if (frame?.event === 'plain_text') {
                  // Only a successful legacy turn can prove that plain stdout is an answer.
                  if (initialized) continue;
                  const text = String(frame.text ?? '');
                  plainTail = appendDiagnosticTail(plainTail, text + '\n');
                  if (authLoginRequired(plainTail)) authRequired = true;
                  if (externalModelBlocked(plainTail)) modelBlocked = true;
                  const diagnostic = extensionDiagnostic(text);
                  if (diagnostic) {
                    if (diagnostic === 'failed') extensionFailed = true;
                  } else if (text.trim() && !(extensionFailed && EXTENSION_NOISE.test(text.trim()))) {
                    legacyOutput.push(text);
                  }
                  continue;
                }
                if (frame?.event !== 'record') continue;
                const value = frame.value;
                if (value?.type === 'system' && value.subtype === 'init') {
                  if (typeof value.session_id !== 'string' || !SESSION_ID_RE.test(value.session_id)) {
                    throw new Error('Unexpected CodeAgent native session');
                  }
                  if (session.nativeSessionId && session.nativeSessionId !== value.session_id) {
                    throw new Error('CodeAgent opened a different native session');
                  }
                  if (!session.nativeSessionId) {
                    session.nativeSessionId = value.session_id;
                    yield { type: 'native_bound', nativeSessionId: value.session_id };
                  }
                  legacyOutput.length = 0;
                  initialized = true;
                  continue;
                }
                if (!initialized) {
                  // A refusal may precede session creation. Accept only explicit
                  // error receipts and never forward pre-init text or bind an ID.
                  if (value?.type === 'result' && value.is_error === true &&
                      (!session.nativeSessionId || !value.session_id || session.nativeSessionId === value.session_id)) {
                    modelBlocked ||= externalModelBlocked(value.result);
                    authRequired ||= authLoginRequired(value.result);
                    errorCode = 'codeagent_cli_error';
                    pendingError = typedError(errorCode, 'CodeAgent 在创建会话前返回错误。');
                  }
                  continue;
                }
                if (value?.session_id && value.session_id !== session.nativeSessionId) {
                  throw new Error('CodeAgent opened a different native session');
                }

                if (value?.type === 'stream_event') {
                  const event = value.event;
                  const lane = value.parent_tool_use_id ?? null;
                  if (event?.type === 'message_start') {
                    const id = event.message?.id;
                    activeMessageId =
                      lane === null && typeof id === 'string' && id ? id : undefined;
                  } else if (event?.type === 'content_block_delta') {
                    const index = event.index;
                    const text = event.delta?.type === 'text_delta' ? event.delta.text : undefined;
                    const thinking = event.delta?.type === 'thinking_delta' ? event.delta.thinking : undefined;
                    if (typeof text === 'string' && text) {
                      emittedText = true;
                      if (activeMessageId && Number.isSafeInteger(index) && index >= 0) {
                        const blocks = streamedText.get(activeMessageId) ?? new Map();
                        blocks.set(index, (blocks.get(index) ?? 0) + text.length);
                        streamedText.set(activeMessageId, blocks);
                      }
                      yield { type: 'output', text };
                    } else if (typeof thinking === 'string' && thinking) {
                      yield { type: 'thinking', text: thinking };
                    }
                  }
                  continue;
                }

                if (value?.type === 'assistant') {
                  if (value.is_api_error_message || value.message?.model === '<synthetic>') continue;
                  const id = value.message?.id;
                  const sent = typeof id === 'string' ? streamedText.get(id) : undefined;
                  const blocks = Array.isArray(value.message?.content) ? value.message.content : [];
                  for (const [index, block] of blocks.entries()) {
                    if (block?.type === 'text' && typeof block.text === 'string') {
                      const sentLength = sent?.get(index) ?? 0;
                      const remaining = block.text.slice(sentLength);
                      if (remaining) {
                        emittedText = true;
                        yield { type: 'output', text: remaining };
                      }
                      if (sent) sent.set(index, Math.max(sentLength, block.text.length));
                    } else if (
                      block?.type === 'tool_use' &&
                      typeof block.id === 'string' &&
                      block.id &&
                      typeof block.name === 'string' &&
                      block.name &&
                      !toolCalls.has(block.id)
                    ) {
                      toolCalls.add(block.id);
                      yield {
                        type: 'tool_call',
                        callId: block.id,
                        name: block.name,
                        ...(block.input === undefined ? {} : { input: block.input }),
                      };
                    }
                  }
                  continue;
                }

                if (value?.type === 'user' && Array.isArray(value.message?.content)) {
                  for (const block of value.message.content) {
                    if (
                      block?.type === 'tool_result' &&
                      typeof block.tool_use_id === 'string' &&
                      block.tool_use_id &&
                      toolCalls.has(block.tool_use_id) &&
                      !toolResults.has(block.tool_use_id)
                    ) {
                      toolResults.add(block.tool_use_id);
                      const rawOutput = Array.isArray(block.content)
                        ? block.content
                            .map((entry) => (typeof entry?.text === 'string' ? entry.text : ''))
                            .filter(Boolean)
                            .join('\n')
                        : typeof block.content === 'string'
                          ? block.content
                          : '';
                      yield {
                        type: 'tool_result',
                        callId: block.tool_use_id,
                        status: block.is_error === true ? 'error' : 'ok',
                        ...(rawOutput ? { output: rawOutput.slice(0, 8192) } : {}),
                      };
                    }
                  }
                  continue;
                }

                if (value?.type === 'result') {
                  terminal = value;
                  const detail =
                    typeof value.result === 'string' ? stripExtensionDiagnostics(value.result) : { failed: false, text: '' };
                  const failed = value.is_error || value.subtype !== 'success';
                  if (failed) {
                    // A structured protocol error can carry the same login or policy
                    // confirmation as plain stderr. Defer the error event so that
                    // confirmation wins even when stderr is drained after the receipt.
                    if (typeof value.result === 'string' && externalModelBlocked(value.result)) {
                      modelBlocked = true;
                      errorCode = EXTERNAL_MODEL_BLOCKED_CODE;
                      pendingError = typedError(EXTERNAL_MODEL_BLOCKED_CODE, EXTERNAL_MODEL_BLOCKED_MESSAGE);
                    } else if (typeof value.result === 'string' && authLoginRequired(value.result)) {
                      authRequired = true;
                      errorCode = NOT_LOGGED_IN_CODE;
                      pendingError = typedError(NOT_LOGGED_IN_CODE, NOT_LOGGED_IN_MESSAGE);
                    } else if (detail.failed) {
                      // The receipt is a known extension/npm failure. Its remaining lines may be
                      // auth text or an exception path, so never forward any of them.
                      extensionFailed = true;
                      errorCode = 'codeagent_extension_unavailable';
                      pendingError = {
                        type: 'error',
                        code: errorCode,
                        disposition: 'terminal',
                        message: initialized ? EXTENSION_TURN_MESSAGE : EXTENSION_STARTUP_MESSAGE,
                      };
                    } else {
                      errorCode = KNOWN_RESULT_ERRORS.has(value.subtype)
                        ? value.subtype
                        : 'codeagent_cli_error';
                      const detailText = detail.text.trim().slice(0, 600);
                      pendingError = {
                        type: 'error',
                        code: errorCode,
                        disposition: 'terminal',
                        message: detailText
                          ? sanitizeFailureText(detailText)
                          : value.is_error
                            ? 'CodeAgent turn failed.'
                            : 'CodeAgent CLI returned an error.',
                      };
                    }
                  } else if (!emittedText) {
                    if (detail.text.trim()) {
                      // Some builds only put the answer in the result receipt. Preserve its
                      // Markdown layout and never repeat text that already streamed.
                      emittedText = true;
                      yield {
                        type: 'output',
                        text: detail.text.endsWith('\n') ? detail.text : detail.text + '\n',
                      };
                    } else if (detail.failed) {
                      // A success receipt that only repeats an extension failure is not an answer.
                      extensionFailed = true;
                      errorCode = 'codeagent_extension_unavailable';
                      pendingError = {
                        type: 'error',
                        code: errorCode,
                        disposition: 'terminal',
                        message: initialized ? EXTENSION_TURN_MESSAGE : EXTENSION_STARTUP_MESSAGE,
                      };
                    }
                  }
                }
              }

              const [exits] = await Promise.all([Array.fromAsync(child.exit), stderr]);
              const exited = exits[0];
              const usage = cliUsage(terminal);
              const success =
                exited?.code === 0 &&
                !errorCode &&
                (initialized
                  ? terminal?.subtype === 'success' && terminal.is_error !== true
                  : legacyOutput.length > 0);
              if (success && !signal.aborted && !initialized) {
                for (const text of legacyOutput) {
                  emittedText = true;
                  yield { type: 'output', text: text.endsWith('\n') ? text : text + '\n' };
                }
              } else if (!signal.aborted && !success && !errorCode) {
                let message;
                if (modelBlocked) {
                  errorCode = EXTERNAL_MODEL_BLOCKED_CODE;
                  message = EXTERNAL_MODEL_BLOCKED_MESSAGE;
                } else if (authRequired) {
                  errorCode = NOT_LOGGED_IN_CODE;
                  message = NOT_LOGGED_IN_MESSAGE;
                } else if (!initialized && extensionFailed) {
                  errorCode = 'codeagent_extension_unavailable';
                  message = EXTENSION_STARTUP_MESSAGE;
                } else if (exited?.code !== 0) {
                  errorCode = 'codeagent_cli_exit';
                  const code = Number.isInteger(exited?.code) ? '（退出码 ' + exited.code + '）' : '';
                  const receipt = terminal ? '已收到完成回执' : '未收到完成回执';
                  const diagnostic = diagnosticTail ? '有标准错误输出' : '标准错误为空';
                  message = !initialized && !terminal && !plainTail && !diagnosticTail
                    ? 'CodeAgent 启动后未返回任何输出' + code + '。请检查客户端安装目录和启动器。'
                    : 'CodeAgent 进程异常退出' + code + '。' + receipt + '，' + diagnostic + '。请检查客户端运行状态后重试。';
                } else {
                  errorCode = 'codeagent_cli_missing_result';
                  message = initialized
                    ? 'CodeAgent 已开始响应，但未返回完成回执。请核对已生成的内容后再重试。'
                    : 'CodeAgent 已退出，未收到模型回复。请检查客户端是否正常启动。';
                }
                pendingError = { type: 'error', code: errorCode, disposition: 'terminal', message };
              }
              if (pendingError && !signal.aborted) {
                pendingError = preferredError(pendingError);
                yield pendingError;
              }
              yield {
                type: 'done',
                outcome: signal.aborted ? 'cancelled' : success ? 'completed' : 'failed',
                ...(errorCode ? { errorCode } : {}),
                ...(usage ? { messageUsage: usage } : {}),
              };
            } catch {
              if (signal.aborted) {
                yield { type: 'done', outcome: 'cancelled' };
                return;
              }
              // Startup/runtime exceptions stay Host-side. The turn still settles with a typed
              // failure so the Host never treats a crashed helper as a completed answer.
              if (pendingError) {
                pendingError = preferredError(pendingError);
                yield pendingError;
              } else if (!errorCode) {
                errorCode = 'codeagent_cli_failed';
                yield {
                  type: 'error',
                  code: errorCode,
                  disposition: 'terminal',
                  message: 'CodeAgent 启动或运行失败，本轮没有正常完成。请检查客户端状态后重试。',
                };
              }
              yield { type: 'done', outcome: 'failed', errorCode };
            } finally {
              cancelListener[Symbol.dispose]();
              turns.delete(input.sessionId);
              await Promise.resolve(child?.terminate?.()).catch(() => {});
            }
          },
          async cancel(input) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
            try {
              await turn.child?.write?.(
                Buffer.from(JSON.stringify({ id: ++controlSeq, method: 'cancel', params: {} }) + '\n'),
              );
            } catch {
              // Fall through to the abort controller and process termination.
            }
            turn.controller.abort();
            try {
              await Promise.resolve(turn.child?.terminate?.()).catch(() => {});
              return { ok: true };
            } catch {
              return { ok: false, code: 'failed' };
            }
          },
          async release(input) {
            const turn = turns.get(input.sessionId);
            sessions.delete(input.sessionId);
            turn?.controller.abort();
            try {
              await Promise.resolve(turn?.child?.terminate?.()).catch(() => {});
              return { ok: true };
            } catch {
              return { ok: false, code: 'failed' };
            }
          },
        },
        async stop() {
          const active = [...turns.values()];
          turns.clear();
          sessions.clear();
          active.forEach(({ controller }) => controller.abort());
          await Promise.all(active.map((turn) => Promise.resolve(turn.child?.terminate?.()).catch(() => {})));
        },
      };
    },
  };
}

export default { create };
