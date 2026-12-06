import { createHash } from 'node:crypto';

import { assistantTextEvent } from './assistant-text-event.mjs';

import { parseClaudeQuotaSample } from './quota.mjs';

const unavailable = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const sessionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function inputTokens(raw) {
  const counts = [raw?.input_tokens, raw?.cache_read_input_tokens, raw?.cache_creation_input_tokens]
    .filter((value) => Number.isSafeInteger(value) && value >= 0);
  const total = counts.reduce((sum, value) => sum + value, 0);
  return counts.length && Number.isSafeInteger(total) ? total : undefined;
}

function readUsage(terminal, lastTurnInputTokens, model) {
  const raw = terminal?.usage;
  const models = terminal?.modelUsage ?? terminal?.model_usage ?? {};
  const windows = Object.values(models);
  const modelUsage = models[model] ?? (windows.length === 1 ? windows[0] : undefined);
  const window = modelUsage?.contextWindow ?? modelUsage?.context_window;
  const costUsd = terminal?.total_cost_usd;
  const counts = Object.fromEntries(
    [
      ['inputTokens', inputTokens(raw)],
      ['outputTokens', raw?.output_tokens],
      ['cacheReadTokens', raw?.cache_read_input_tokens],
      ['cacheCreationTokens', raw?.cache_creation_input_tokens],
      ['lastTurnInputTokens', lastTurnInputTokens],
      ['contextWindowSize', window > 0 ? window : undefined],
    ].filter(([, value]) => Number.isSafeInteger(value) && value >= 0),
  );
  if (Number.isFinite(costUsd) && costUsd >= 0) Object.assign(counts, { costUsd, costEstimated: false });
  return Object.keys(counts).length ? counts : undefined;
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
            const state = (await context?.nativeRuntime?.inspect?.(context.signal)) ?? unavailable;
            return state;
          },
          async quota(_input, context) {
            const terminal = context?.nativeRuntime?.terminal;
            if (!terminal) throw new Error(unavailable.reason);
            const { output, observedAt } = await terminal.capture({ submit: '/usage' }, context.signal);
            return parseClaudeQuotaSample(output, observedAt);
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.prepare) return { ok: false, code: 'failed', reason: unavailable.reason };
            if (!input.instructions.trim()) {
              return { ok: false, code: 'failed', reason: 'Claude Code identity is empty' };
            }
            const nativeSessionId = input.resume?.nativeSessionId;
            if (nativeSessionId && !sessionIdPattern.test(nativeSessionId)) {
              return { ok: false, code: 'resume_unavailable', reason: 'Invalid Claude Code session ID' };
            }
            const prepared = await runtime.prepare(
              {
                hostSessionId: input.sessionId,
                resumeNativeSessionId: nativeSessionId,
                instructions: input.instructions,
              },
              context.signal,
            );
            if (nativeSessionId && prepared.sessionFingerprint !== undefined &&
                prepared.sessionFingerprint !== createHash('sha256').update(input.instructions).digest('hex')) {
              return { ok: false, code: 'resume_unavailable', reason: 'Claude Code identity changed', identityStatus: 'stale' };
            }
            if (nativeSessionId && prepared.nativeSessionId !== nativeSessionId) {
              return { ok: false, code: 'resume_unavailable', reason: 'Claude Code session identity unavailable' };
            }
            if (!prepared.agentFile) {
              return { ok: false, code: 'failed', reason: 'Claude Code identity file is unavailable' };
            }
            sessions.set(input.sessionId, { nativeSessionId, model: input.model, agentFile: prepared.agentFile });
            return {
              ok: true,
              binding: nativeSessionId ? { state: 'bound', nativeSessionId } : { state: 'pending_first_input' },
            };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!runtime?.run || !session || turns.has(input.sessionId)) {
              throw new Error('Claude Code session unavailable');
            }
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            turns.set(input.sessionId, { invocationId: input.invocationId, controller });
            const args = [
              '--print', '--verbose', '--output-format', 'stream-json',
              '--system-prompt-file', session.agentFile,
              '--tools', '', '--strict-mcp-config', '--setting-sources', '',
            ];
            if (session.nativeSessionId) args.push('--resume', session.nativeSessionId);
            if (session.model) args.push('--model', session.model);
            const textBoundary = {};
            const activeMessages = new Map();
            const streamedText = new Map();
            let initialized = false;
            let lastAssistantThinkingOnly = false;
            let lastTurnInputTokens;
            let primaryModel;
            let terminal;
            try {
              const stream = await runtime.run({ hostSessionId: input.sessionId, args, stdin: input.prompt }, signal);
              for await (const frame of stream) {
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
                  const usage = readUsage(terminal, lastTurnInputTokens, primaryModel);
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
                  continue;
                }
                if (!initialized) continue;
                if (value?.session_id && value.session_id !== session.nativeSessionId) {
                  throw new Error('Unexpected Claude Code native session');
                }
                if (value?.type === 'stream_event') {
                  const event = value.event;
                  const lane = value.parent_tool_use_id ?? null;
                  if (event?.type === 'message_start') {
                    const id = event.message?.id;
                    if (lane === null && event.message?.model !== '<synthetic>') {
                      primaryModel = event.message?.model;
                      lastTurnInputTokens = inputTokens(event.message?.usage);
                    }
                    if (typeof id === 'string' && id && event.message.model !== '<synthetic>') {
                      activeMessages.set(lane, { id });
                    } else activeMessages.delete(lane);
                  } else if (event?.type === 'message_delta' && lane === null && activeMessages.has(lane)) {
                    lastTurnInputTokens ??= inputTokens(event.usage);
                  } else if (event?.type === 'message_stop') {
                    activeMessages.delete(lane);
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
                    else if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name) {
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
                    if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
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
                  if (value.is_error && typeof value.result === 'string' && value.result.trim()) {
                    yield {
                      type: 'error',
                      code: typeof value.subtype === 'string' ? value.subtype : 'claude_cli_error',
                      disposition: 'terminal',
                      message: value.result.trim().slice(0, 600),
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
