import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { assistantTextEvent } from './assistant-text-event.mjs';
import { claudeNativeOptions, detectClaudeNative } from './native-configuration.mjs';
import { claudeCompaction, claudeInputTokens, claudeMcpStatus, claudeUsage } from './observations.mjs';

import { parseClaudeQuotaSample } from './quota.mjs';

const unavailable = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function openPrintProcess(runtime, hostSessionId, action, signal) {
  if (!runtime?.prepare || !runtime.openProcess) throw new Error(unavailable.reason);
  const { readOnly } = await runtime.prepare({ hostSessionId }, signal);
  const planId = readOnly ? action + '-read-only' : action;
  const child = await runtime.openProcess({ hostSessionId, planId }, signal);
  const exit = (async () => {
    for await (const result of child.exit) return result;
    throw new Error('Claude Code exited without a status');
  })();
  void exit.catch(() => {});
  const drain = (async () => {
    for await (const _line of child.stderr) {
      // The Host retains sanitized diagnostics. They do not enter the event stream.
    }
  })();
  void drain.catch(() => {});
  return { child, exit, records: readNdjson(child.stdout) };
}

async function* printTurn(runtime, sessionId, signal) {
  const { child, records, exit } = await openPrintProcess(runtime, sessionId, 'print-turn', signal);
  try {
    const { value: prepared } = await records.next();
    if (prepared?.kind !== 'prepared' || !runtime.recordPreparedInput || !child.writeFrozenInput)
      throw new Error('Claude Code did not prepare its native input');
    await runtime.recordPreparedInput({
      nativeInstructions: prepared.instructions,
      ...(prepared.promptSuffix && { promptSuffix: prepared.promptSuffix }),
      ...(prepared.appendInstructions && { appendInstructions: prepared.appendInstructions }),
      ...(prepared.declaredServerNames && { declaredServerNames: prepared.declaredServerNames }),
    }, signal);
    await child.writeFrozenInput();
    await child.endInput();
    yield* records;
    yield { kind: 'exit', ...await exit };
  } finally {
    await child.terminate();
  }
}

function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      return {
        actions: {
          describe: () => ({ title: 'Claude Code' }),
          async detect(_input, context) {
            return (await detectClaudeNative(context)) ?? unavailable;
          },
          options: claudeNativeOptions,
          async quota(_input, context) {
            const terminal = context?.nativeRuntime?.terminal;
            if (!terminal) throw new Error(unavailable.reason);
            const { output, observedAt } = await terminal.capture({ submit: '/usage' }, context.signal);
            return parseClaudeQuotaSample(output, observedAt);
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess) return { ok: false, code: 'failed', reason: unavailable.reason };
            if (!input.instructions.trim()) {
              return { ok: false, code: 'failed', reason: 'Claude Code identity is empty' };
            }
            const nativeSessionId = input.resume?.nativeSessionId;
            if (nativeSessionId && !sessionIdPattern.test(nativeSessionId)) {
              return { ok: false, code: 'resume_unavailable', reason: 'Invalid Claude Code session ID' };
            }
            const { child, records, exit } = await openPrintProcess(runtime, input.sessionId, 'print-open', context.signal);
            try {
              await child.endInput();
              const frames = await Array.fromAsync(records);
              const identity = frames.length === 1 && frames[0]?.kind === 'identity' ? frames[0].status : 'unavailable';
              if (nativeSessionId && identity === 'stale') {
                return { ok: false, code: 'resume_unavailable', reason: 'Claude Code identity changed', identityStatus: 'stale' };
              }
              if (identity !== 'ready' || (await exit).code !== 0) {
                return {
                  ok: false, code: nativeSessionId ? 'resume_unavailable' : 'failed',
                  reason: 'Claude Code session identity unavailable',
                };
              }
            } finally {
              await child.terminate();
            }
            sessions.set(input.sessionId, { nativeSessionId });
            return {
              ok: true,
              binding: nativeSessionId ? { state: 'bound', nativeSessionId } : { state: 'pending_first_input' },
            };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess || !session || turns.has(input.sessionId)) {
              throw new Error('Claude Code session unavailable');
            }
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            turns.set(input.sessionId, { invocationId: input.invocationId, controller });
            const textBoundary = {};
            const activeMessages = new Map();
            const streamedText = new Map();
            const toolCalls = new Map();
            let initialized = false;
            let lastAssistantThinkingOnly = false;
            let lastTurnInputTokens;
            let primaryModel;
            let terminal;
            try {
              for await (const frame of printTurn(runtime, input.sessionId, signal)) {
                if (frame.kind === 'exit') {
                  const success = frame.code === 0 && initialized && terminal?.subtype === 'success' && !terminal.is_error;
                  const malformed = success && terminal.result === '' && lastAssistantThinkingOnly;
                  if (malformed && !signal.aborted) {
                    yield {
                      type: 'error',
                      code: 'malformed_toolcall',
                      disposition: 'terminal',
                      message: 'malformed_toolcall: Claude 本轮工具调用未完成，客户端没有返回文本或工具调用。',
                    };
                  }
                  const usage = claudeUsage(terminal, lastTurnInputTokens, primaryModel);
                  yield {
                    type: 'done',
                    outcome: signal.aborted ? 'cancelled' : success && !malformed ? 'completed' : 'failed',
                    ...(usage ? { messageUsage: usage } : {}),
                  };
                  return;
                }
                if (signal.aborted) continue;
                const value = frame.value;
                if (value?.type === 'system' && value.subtype === 'init') {
                  if (typeof value.session_id !== 'string' || !sessionIdPattern.test(value.session_id) ||
                      (session.nativeSessionId && session.nativeSessionId !== value.session_id)) {
                    throw new Error('Unexpected Claude Code native session');
                  }
                  if (!session.nativeSessionId) {
                    session.nativeSessionId = value.session_id;
                    yield { type: 'native_bound', nativeSessionId: value.session_id };
                  }
                  initialized = true;
                  const status = claudeMcpStatus(value);
                  if (status) yield status;
                  continue;
                }
                if (!initialized) continue;
                if (value?.session_id && value.session_id !== session.nativeSessionId) {
                  throw new Error('Unexpected Claude Code native session');
                }
                const compaction = value && claudeCompaction(value, session.nativeSessionId);
                if (compaction) yield compaction;
                if (value?.type === 'stream_event') {
                  const event = value.event;
                  const lane = value.parent_tool_use_id ?? null;
                  if (event?.type === 'message_start') {
                    const id = event.message?.id;
                    if (lane === null && event.message?.model !== '<synthetic>') {
                      primaryModel = event.message?.model;
                      lastTurnInputTokens = claudeInputTokens(event.message?.usage);
                    }
                    if (typeof id === 'string' && id && event.message.model !== '<synthetic>') {
                      activeMessages.set(lane, { id });
                    } else activeMessages.delete(lane);
                  } else if (event?.type === 'message_delta' && lane === null && activeMessages.has(lane)) {
                    lastTurnInputTokens ??= claudeInputTokens(event.usage);
                  } else if (event?.type === 'message_stop') {
                    if (activeMessages.delete(lane) && lane === null) yield { type: 'agent_loop' };
                  } else {
                    const active = activeMessages.get(lane);
                    if (active && event?.type === 'content_block_start') active.index = event.index;
                    const id = active?.id;
                    const part = event?.type === 'content_block_delta' && event.delta?.type === 'text_delta'
                      ? event.delta.text
                      : event?.type === 'content_block_start' && event.content_block?.type === 'text'
                        ? event.content_block.text
                        : undefined;
                    if (id && Number.isSafeInteger(event?.index) && event.index >= 0 && typeof part === 'string' && part) {
                      const blocks = streamedText.get(id) ?? new Map();
                      blocks.set(event.index, (blocks.get(event.index) ?? 0) + part.length);
                      streamedText.set(id, blocks);
                      yield assistantTextEvent({ message: { id } }, { type: 'text', text: part }, event.index, textBoundary);
                    }
                  }
                  continue;
                }
                if (value?.type === 'assistant') {
                  if (value.is_api_error_message || value.message?.model === '<synthetic>') continue;
                  const id = value.message?.id;
                  const sent = streamedText.get(id);
                  const active = activeMessages.get(value.parent_tool_use_id ?? null);
                  const blocks = Array.isArray(value.message?.content) ? value.message.content : [];
                  let publicNarration = false;
                  for (const [index, block] of blocks.entries()) {
                    // Claude emits single-block snapshots before the original indexed content_block_stop.
                    const streamIndex = blocks.length === 1 && active?.id === id ? active?.index ?? index : index;
                    const sentLength = sent?.get(streamIndex) ?? 0;
                    const remaining = block?.type === 'text' && typeof block.text === 'string' && sentLength
                      ? { ...block, text: block.text.slice(sentLength) }
                      : block;
                    if (sent && block?.type === 'text' && typeof block.text === 'string') {
                      sent.set(streamIndex, Math.max(sentLength, block.text.length));
                    }
                    const text = assistantTextEvent(value, remaining, index, textBoundary);
                    if (text) {
                      publicNarration ||= text.type === 'provider_summary';
                      yield text;
                    }
                    else if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name && !toolCalls.has(block.id)) {
                      toolCalls.set(block.id, false);
                      yield {
                        type: 'tool_call',
                        callId: block.id,
                        name: block.name,
                        ...(block.input === undefined ? {} : { input: block.input }),
                      };
                    }
                  }
                  // Only the last assistant reply decides whether an explicit empty success is malformed.
                  lastAssistantThinkingOnly = !publicNarration && !sent?.size && blocks.some((block) =>
                    block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim(),
                  ) && !blocks.some((block) => block?.type === 'text' ||
                    (block?.type === 'tool_use' && typeof block.name === 'string'),
                  );
                } else if (value?.type === 'user' && Array.isArray(value.message?.content)) {
                  for (const block of value.message.content) {
                    if (block?.type === 'tool_result' && toolCalls.get(block.tool_use_id) === false) {
                      toolCalls.set(block.tool_use_id, true);
                      const rawOutput = Array.isArray(block.content)
                        ? block.content.map((entry) => (typeof entry?.text === 'string' ? entry.text : '')).filter(Boolean).join('\n')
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
                } else if (value?.type === 'result') {
                  terminal = value;
                  if (value.is_error || value.subtype !== 'success') {
                    const known = new Map([
                      ['error_max_turns', 'Max turns exceeded'],
                      ['error_max_budget_usd', 'Budget limit reached'],
                      ['error_during_execution', 'Execution error'],
                      ['error_max_structured_output_retries', 'Structured output retries exceeded'],
                    ]);
                    const code = known.has(value.subtype) ? value.subtype : 'claude_cli_error';
                    const detail = typeof value.result === 'string' ? value.result.trim() : '';
                    yield {
                      type: 'error',
                      code,
                      disposition: 'terminal',
                      message: detail.slice(0, 600) || known.get(code) || 'Claude Code turn failed.',
                    };
                  }
                }
              }
            } finally {
              turns.delete(input.sessionId);
            }
          },
          cancel(input) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
            turn.controller.abort();
            return { ok: true };
          },
          release(input) {
            turns.get(input.sessionId)?.controller.abort();
            sessions.delete(input.sessionId);
            return { ok: true };
          },
        },
        stop() {
          for (const turn of turns.values()) turn.controller.abort();
          turns.clear();
          sessions.clear();
        },
      };
    },
  };
}

export default { create };
