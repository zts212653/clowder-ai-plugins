import { addAbortListener } from 'node:events';
import { readNdjson } from '../../../acp-runtime-utils/src/ndjson.mjs';

const unavailable = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const KNOWN_RESULT_ERRORS = new Set([
  'error_max_turns',
  'error_max_budget_usd',
  'error_during_execution',
  'error_max_structured_output_retries',
]);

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

function drain(stream) {
  return (async () => {
    for await (const _chunk of stream) {
      // Sanitized diagnostics stay on the Host side; they never enter the agent stream.
    }
  })();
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
            const frames = await readHelperFrames(runtime, input.sessionId, planId, context.signal);
            const failure = failureOf(frames);
            if (failure) {
              return {
                ok: false,
                code: expected ? 'resume_unavailable' : failure.code || 'failed',
                reason: failure.reason || 'CodeAgent session identity unavailable',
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
            const legacyOutput = [];
            let extensionFailed = false;
            let terminal;
            let errorCode;
            let activeMessageId;
            const streamedText = new Map();
            const toolCalls = new Set();
            const toolResults = new Set();
            let child;

            try {
              child = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, signal);
              turn.child = child;
              const stderr = drain(child.stderr);
              void stderr.catch(() => {});

              for await (const frame of readNdjson(child.stdout)) {
                signal.throwIfAborted();
                if (frame?.event === 'failure') {
                  yield {
                    type: 'error',
                    code: frame.code || 'codeagent_cli_failed',
                    message: frame.message || frame.reason || 'CodeAgent CLI 调用失败。',
                    disposition: 'terminal',
                  };
                  yield {
                    type: 'done',
                    outcome: 'failed',
                    ...(frame.code ? { errorCode: frame.code } : {}),
                  };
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
                  const extension = /^\s*npm\s*(?:插件|扩展)\s*(?:下载|加载|安装)\s*(中|失败)/i.exec(text);
                  if (extension) {
                    if (extension[1] === '失败') extensionFailed = true;
                  } else if (text.trim()) {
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
                if (!initialized) continue;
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
                      if (remaining) yield { type: 'output', text: remaining };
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
                  if (value.is_error || value.subtype !== 'success') {
                    errorCode = KNOWN_RESULT_ERRORS.has(value.subtype)
                      ? value.subtype
                      : 'codeagent_cli_error';
                    const detail = typeof value.result === 'string' ? value.result.trim() : '';
                    yield {
                      type: 'error',
                      code: errorCode,
                      disposition: 'terminal',
                      message:
                        detail.slice(0, 600) ||
                        (value.is_error ? 'CodeAgent turn failed.' : 'CodeAgent CLI returned an error.'),
                    };
                  }
                }
              }

              const [exits] = await Promise.all([Array.fromAsync(child.exit), stderr]);
              const exited = exits[0];
              const usage = cliUsage(terminal);
              const success =
                exited?.code === 0 &&
                (initialized
                  ? terminal?.subtype === 'success' && terminal.is_error !== true
                  : !extensionFailed && legacyOutput.length > 0);
              if (success && !signal.aborted && !initialized) {
                for (const text of legacyOutput) {
                  yield { type: 'output', text: text.endsWith('\n') ? text : text + '\n' };
                }
              } else if (!signal.aborted && !success && !errorCode) {
                let message;
                if (!initialized && extensionFailed) {
                  errorCode = 'codeagent_extension_unavailable';
                  message = 'CodeAgent 启动时未能加载本地扩展，尚未收到模型回复。请确认客户端扩展可用后重试。';
                } else if (exited?.code !== 0) {
                  errorCode = 'codeagent_cli_exit';
                  const code = Number.isInteger(exited?.code) ? '（退出码 ' + exited.code + '）' : '';
                  message = 'CodeAgent 进程异常退出' + code + '。请检查客户端运行状态后重试。';
                } else {
                  errorCode = 'codeagent_cli_missing_result';
                  message = initialized
                    ? 'CodeAgent 已开始响应，但未返回完成回执。请核对已生成的内容后再重试。'
                    : 'CodeAgent 已退出，未收到模型回复。请检查客户端是否正常启动。';
                }
                yield { type: 'error', code: errorCode, disposition: 'terminal', message };
              }
              yield {
                type: 'done',
                outcome: signal.aborted ? 'cancelled' : success ? 'completed' : 'failed',
                ...(errorCode ? { errorCode } : {}),
                ...(usage ? { messageUsage: usage } : {}),
              };
            } catch (error) {
              if (signal.aborted) {
                yield { type: 'done', outcome: 'cancelled' };
                return;
              }
              throw error;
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
