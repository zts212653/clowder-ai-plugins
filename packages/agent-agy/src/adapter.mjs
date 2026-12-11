import { basename, dirname } from 'node:path';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import declaration from '../agent-adapter-v2.json' with { type: 'json' };
import { createAgyStdioAcp } from './acp-stdio.mjs';
import { streamAgyAcpTurn } from './acp-turn.mjs';
import {
  encodeAgyStreamJsonUserMessage,
  parseAgyStreamJsonLine,
  summarizeAgyStreamJsonTurn,
} from './agy-stream-json-parser.mjs';
import { agyMcpToolName } from './agy-stream-json-fields.mjs';
import { readAgyCatalog } from './model-catalog.mjs';
import { inspectAgyNativeProcess, readAgyNativeRecord, runAgyNativeProcess } from './native-process.mjs';
import { parseAgyCliUsageWindows } from './quota.mjs';

const capabilities = { carriers: declaration.adapters[0].carriers };
const carrierMetadata = {
  defaultCarrier: 'acp',
  supportedCarriers: ['acp', 'cli'],
  supportsNativeTool: { acp: true, cli: true },
};

const unavailable = {
  status: 'unavailable',
  reason: 'native_runtime_port_unavailable',
};
const nativeKey = /^[a-z0-9][a-z0-9_-]{0,199}$/i;

const deniedTerminalPatterns = [
  /\b(?:401|403|UNAUTHENTICATED|UNAUTHORIZED|PERMISSION_DENIED)\b|permission denied/i,
  /invalid api key|authentication (?:failed|required|interrupted)|profile is not authenticated|Not logged in/i,
  /forbidden.*api|provided authorization grant is invalid/i,
  /flagged for possible cybersecurity risk|Your previous response was blocked by content safety filters/i,
];
function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      async function readLocalHistory(nativeRuntime, sessionId, planId, signal) {
        const child = await nativeRuntime.openProcess({ hostSessionId: sessionId, planId }, signal);
        const { frame, result } = await readAgyNativeRecord(child, signal);
        if (result?.code !== 0 || !frame) throw new Error('Antigravity ACP local sessions unavailable');
        return frame;
      }
      async function openAcp(runtime, hostSessionId, resumeId, signal) {
        const child = await runtime.openProcess({ hostSessionId, args: [] }, signal);
        const acp = createAgyStdioAcp(child);
        try {
          const nativeSessionId = await acp.open(
            resumeId,
            (capabilities) => runtime.acpStdio.plan({ hostSessionId, capabilities }, signal),
            signal,
          );
          await runtime.acpStdio.bind({ hostSessionId, nativeSessionId }, signal);
          return { carrier: 'acp', acp, nativeSessionId };
        } catch (error) {
          await acp.release().catch(() => {});
          signal.throwIfAborted();
          throw error;
        }
      }
      return {
        actions: {
          describe: () => ({ title: 'Antigravity' }),
          async detect(_input, context) {
            const state =
              (await context?.nativeRuntime?.inspect?.(context.signal)) ??
              unavailable;
            if (state.status !== 'ready') {
              return {
                ...state,
                ...carrierMetadata,
                onboardingEligible: false,
                requiresSetup: true,
                setupTarget: 'inline',
                setupHint: '请确认 Antigravity CLI 已安装并完成本机登录后重试。',
              };
            }
            // A successful native inspection is usable evidence. Only an actually
            // missing model route asks the member to choose one explicitly.
            return {
              ...state,
              ...carrierMetadata,
              onboardingEligible: state.requiresSetup !== true,
              ...(state.requiresSetup !== true && { requiresSetup: false }),
              capabilities,
              ...(state.requiresExplicitModel ? { requiresExplicitModel: true } : {}),
            };
          },
          async catalog() {
            return readAgyCatalog();
          },

          async quota(_input, context) {
            const terminal = context?.nativeRuntime?.terminal;
            if (!terminal) throw new Error(unavailable.reason);
            const { output, observedAt } = await terminal.capture({ submit: '/usage' }, context.signal);
            const windows = parseAgyCliUsageWindows(output);
            if (!windows.length) throw new Error('Antigravity quota observation unavailable');
            return { source: 'native-command', observedAt, windows };
          },
          async listLocalSessions({ limit, sessionId }, context) {
            if (context?.nativeRuntime?.openProcess)
              return readLocalHistory(context.nativeRuntime, sessionId, 'native-acp-list', context.signal);
            const sessions = context?.nativeRuntime?.localSessions;
            if (!sessions?.list) throw new Error('Antigravity ACP local session list unavailable');
            return sessions.list(limit, context.signal);
          },
          async inspectLocalSession({ sessionId }, context) {
            if (context?.nativeRuntime?.openProcess)
              return readLocalHistory(context.nativeRuntime, sessionId, 'native-acp-history', context.signal);
            const sessions = context?.nativeRuntime?.localSessions;
            if (!sessions?.inspect) throw new Error('Antigravity ACP local session inspection unavailable');
            return sessions.inspect(sessionId, context.signal);
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess && !runtime?.prepare && !runtime?.acp)
              return { ok: false, code: 'failed', reason: unavailable.reason };
            if (!input.instructions.trim())
              return {
                ok: false,
                code: 'failed',
                reason: 'Antigravity identity is empty',
              };
            const nativeSessionId = input.resume?.nativeSessionId;
            if (nativeSessionId && !nativeKey.test(nativeSessionId)) {
              return {
                ok: false,
                code: 'resume_unavailable',
                reason: 'Invalid Antigravity conversation ID',
              };
            }
            if (runtime.acp) {
              const result = await runtime.acp.open({
                hostSessionId: input.sessionId,
                ...(nativeSessionId ? { resumeNativeSessionId: nativeSessionId } : {}),
              }, context.signal);
              if (!result.ok) return { ...result, reason: result.reason ?? 'Antigravity ACP session unavailable' };
              if (!nativeKey.test(result.nativeSessionId) || (nativeSessionId && result.nativeSessionId !== nativeSessionId)) {
                await runtime.acp.release(input.sessionId);
                return {
                  ok: false, code: nativeSessionId ? 'resume_unavailable' : 'failed',
                  reason: 'Unexpected Antigravity ACP session',
                };
              }
              sessions.set(input.sessionId, { carrier: 'host-acp', nativeSessionId: result.nativeSessionId });
              return { ok: true, binding: { state: 'bound', nativeSessionId: result.nativeSessionId } };
            }
            if (runtime.openProcess && runtime.acpStdio) {
              try {
                const session = await openAcp(runtime, input.sessionId, nativeSessionId, context.signal);
                sessions.set(input.sessionId, session);
                return { ok: true, binding: { state: 'bound', nativeSessionId: session.nativeSessionId } };
              } catch {
                context.signal.throwIfAborted();
                return {
                  ok: false, code: nativeSessionId ? 'resume_unavailable' : 'failed', reason: 'Antigravity ACP session unavailable',
                };
              }
            }
            if (runtime.openProcess && runtime.prepare) {
              try {
                const { readOnly, carrier } = await runtime.prepare({
                  hostSessionId: input.sessionId, resumeNativeSessionId: nativeSessionId, instructions: input.instructions,
                }, context.signal);
                const plan = carrier === 'acp' ? 'native-acp-open' : 'native-cli-open';
                const planId = readOnly ? plan + '-read-only' : plan;
                const child = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, context.signal);
                const verified = await inspectAgyNativeProcess(child, context.signal);
                if (!verified.ok || verified.nativeSessionId !== nativeSessionId) {
                  return {
                    ok: false, code: nativeSessionId ? 'resume_unavailable' : 'failed',
                    reason: verified.setupRequired ? 'AGY_NATIVE_SETUP_REQUIRED' : 'Antigravity conversation unavailable',
                  };
                }
                sessions.set(input.sessionId, { carrier: carrier === 'acp' ? 'planned-acp' : 'cli', nativeSessionId });
                return {
                  ok: true, binding: nativeSessionId ? { state: 'bound', nativeSessionId } : { state: 'pending_first_input' },
                };
              } catch {
                context.signal.throwIfAborted();
                return { ok: false, code: nativeSessionId ? 'resume_unavailable' : 'failed', reason: 'Antigravity CLI unavailable' };
              }
            }
            if (!runtime.prepare || runtime.openProcess) {
              return { ok: false, code: 'failed', reason: unavailable.reason };
            }
            const prepared = await runtime.prepare(
              {
                hostSessionId: input.sessionId,
                resumeNativeSessionId: nativeSessionId,
                instructions: input.instructions,
              },
              context.signal,
            );
            const verifiedNativeSessionId = prepared.nativeSessionId;
            if (
              verifiedNativeSessionId !== undefined &&
              (typeof verifiedNativeSessionId !== 'string' ||
                !nativeKey.test(verifiedNativeSessionId))
            ) {
              return {
                ok: false,
                code: 'resume_unavailable',
                reason: 'Unexpected Antigravity conversation ID',
              };
            }
            if (
              nativeSessionId &&
              verifiedNativeSessionId !== nativeSessionId
            ) {
              return {
                ok: false,
                code: 'resume_unavailable',
                reason: 'Antigravity conversation unavailable',
              };
            }
            // The Host may hand over a verified conversation without a redundant
            // resume request; adopt it so the first turn continues that profile.
            const boundNativeSessionId =
              nativeSessionId ?? verifiedNativeSessionId;
            const agentName =
              prepared.agentFile && basename(dirname(prepared.agentFile));
            if (
              !agentName ||
              !nativeKey.test(agentName) ||
              basename(prepared.agentFile) !== 'agent.md'
            ) {
              return {
                ok: false,
                code: 'failed',
                reason: 'Antigravity agent file is unavailable',
              };
            }
            sessions.set(input.sessionId, {
              nativeSessionId: boundNativeSessionId,
              agentName,
              model: input.model,
            });
            return {
              ok: true,
              binding: boundNativeSessionId
                ? { state: 'bound', nativeSessionId: boundNativeSessionId }
                : { state: 'pending_first_input' },
            };
          },
          async *startTurn(input, context) {
            let session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            const granted = session?.carrier === 'host-acp' ? runtime?.acp
              : session?.carrier === 'acp' ? runtime?.acpStdio
              : session?.carrier === 'cli' || session?.carrier === 'planned-acp' ? runtime?.openProcess : runtime?.run;
            if (!session || turns.has(input.sessionId) || !granted)
              throw new Error('Antigravity session unavailable');
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            turns.set(input.sessionId, {
              invocationId: input.invocationId,
              controller,
            });
            if (session.carrier === 'host-acp') {
              try {
                yield* streamAgyAcpTurn(runtime.acp, input, session.nativeSessionId, signal);
              } finally {
                turns.delete(input.sessionId);
              }
              return;
            }
            if (session.carrier === 'acp') {
              try {
                if (session.acp.needsReopen) {
                  await session.acp.release();
                  session = await openAcp(runtime, input.sessionId, session.nativeSessionId, signal);
                  sessions.set(input.sessionId, session);
                }
                const { acp, nativeSessionId } = session;
                const images = await runtime.acpStdio.authorize({
                  hostSessionId: input.sessionId, nativeSessionId, prompt: input.prompt,
                }, signal);
                yield* streamAgyAcpTurn({
                  prompt: (value, signal) => acp.prompt({
                    ...value,
                    images,
                    permission: (requestId, params) => runtime.acpStdio.permission({ requestId, params }, signal),
                  }, signal),
                }, input, nativeSessionId, signal);
              } finally {
                turns.delete(input.sessionId);
                await runtime.acpStdio.finish?.();
              }
              return;
            }
            if (session.carrier === 'planned-acp') {
              let child;
              try {
                const { readOnly } = await runtime.prepare({
                  hostSessionId: input.sessionId, resumeNativeSessionId: session.nativeSessionId, instructions: input.instructions,
                }, signal);
                child = await runtime.openProcess({
                  hostSessionId: input.sessionId, planId: readOnly ? 'native-acp-turn-read-only' : 'native-acp-turn',
                }, signal);
                const retired = Array.fromAsync(child.exit);
                void retired.catch(() => undefined);
                void (async () => { for await (const _ of child.stderr) { /* drained */ } })().catch(() => undefined);
                const frames = readNdjson(child.stdout);
                const { value } = await frames.next();
                const id = value?.nativeSessionId;
                if (
                  value?.event !== 'acp_bound' || typeof id !== 'string' || !nativeKey.test(id) ||
                  (session.nativeSessionId && session.nativeSessionId !== id)
                ) throw new Error('Antigravity ACP did not confirm its admitted conversation');
                await runtime.recordPreparedInput({ nativeInstructions: value.nativeInstructions }, signal);
                session.nativeSessionId = id;
                yield { type: 'native_bound', nativeSessionId: id };
                await child.writeFrozenInput();
                await child.endInput();
                const acp = { async *prompt() {
                  for await (const packet of frames) {
                    if (packet.event !== 'acp_frame') throw new Error('Antigravity ACP returned an unexpected frame');
                    if (packet.frame.kind === 'terminal') {
                      const [exit] = await retired;
                      if (exit?.code !== 0) throw new Error('Antigravity ACP did not retire normally');
                    }
                    yield packet.frame;
                  }
                } };
                yield* streamAgyAcpTurn(acp, input, id, signal);
              } finally {
                turns.delete(input.sessionId);
                await child?.terminate();
              }
              return;
            }
            const args = [
              '--agent',
              session.agentName,
              '--input-format',
              'stream-json',
              '--output-format',
              'stream-json',
              '--print=',
            ];
            if (session.model) args.push('--model', session.model);
            if (session.nativeSessionId)
              args.push('--conversation', session.nativeSessionId);
            const events = [];
            const checkpoints = new Set();
            let initConversationId;
            let hasTerminalResult = false;
            try {
              const stream = session.carrier === 'cli'
                ? await (async () => {
                  const { readOnly } = await runtime.prepare({
                    hostSessionId: input.sessionId, resumeNativeSessionId: session.nativeSessionId, instructions: input.instructions,
                  }, signal);
                  const child = await runtime.openProcess({
                    hostSessionId: input.sessionId, planId: readOnly ? 'native-cli-read-only' : 'native-cli-turn',
                  }, signal);
                  return runAgyNativeProcess(child, { nativeSessionId: session.nativeSessionId }, signal,
                    runtime.recordPreparedInput.bind(runtime));
                })()
                : await runtime.run({
                  hostSessionId: input.sessionId,
                  args,
                  stdin: encodeAgyStreamJsonUserMessage(input.prompt) + '\n',
                }, signal);
              for await (const frame of stream) {
                if (frame.kind === 'exit') {
                  const turn = summarizeAgyStreamJsonTurn(events, (error) =>
                    deniedTerminalPatterns.some((pattern) => pattern.test(error)),
                  );
                  const terminal = events.at(-1);
                  const associatedResponse =
                    events[0]?.kind === 'init' &&
                    initConversationId === session.nativeSessionId &&
                    terminal?.kind === 'result' &&
                    terminal.conversationId === session.nativeSessionId &&
                    terminal.hasResponse &&
                    events.slice(1, -1).every((event) => event.kind === 'step');
                  const cleanExit = frame.code === 0 && Boolean(session.nativeSessionId);
                  const unconfirmed = turn.outcome === 'unconfirmed' && !turn.deniedActions.length && associatedResponse;
                  const success = cleanExit && (turn.outcome === 'ok' || unconfirmed);
                  const denialExplanation = cleanExit && turn.outcome === 'denied' && associatedResponse && turn.finalText.trim();
                  if (!signal.aborted) {
                    for (const call of turn.toolCalls) {
                      const callId = 'agy-step-' + call.stepIndex;
                      const mcpName = agyMcpToolName(call.toolName, call.parameters);
                      const args = call.parameters.Arguments;
                      const toolInput = mcpName && args && typeof args === 'object' && !Array.isArray(args)
                        ? args
                        : call.parameters;
                      yield { type: 'tool_call', callId, name: mcpName ?? call.toolName.slice(0, 512), input: toolInput };
                      const status = call.errorMessage || call.state === 'ERROR' ? 'error' : call.state === 'DONE' ? 'ok' : 'unknown';
                      const output = [call.output, call.errorMessage && !call.output?.includes(call.errorMessage) ? call.errorMessage : '']
                        .filter(Boolean)
                        .join('\n\n');
                      yield {
                        type: 'tool_result', callId, status,
                        ...(output ? { output: output.slice(0, 8192) } : {}),
                      };
                    }
                    if (success || denialExplanation) {
                      if (unconfirmed) yield { type: 'status', detail: 'AGY 部分步骤身份未确认，已保留完整回复。' };
                      yield { type: 'output', text: turn.finalText };
                    }
                  }
                  // The result frame reports cumulative session usage. Only steps account for this turn.
                  const usage = turn.turnUsage;
                  const messageUsage = {
                    ...(usage?.inputTokens != null ? { inputTokens: usage.inputTokens } : {}),
                    ...(usage?.outputTokens != null ? { outputTokens: usage.outputTokens } : {}),
                    ...(usage?.cacheReadTokens != null ? { cacheReadTokens: usage.cacheReadTokens } : {}),
                    ...(usage?.totalTokens != null ? { totalTokens: usage.totalTokens } : {}),
                    ...(turn.lastTurnInputTokens != null ? { lastTurnInputTokens: turn.lastTurnInputTokens } : {}),
                    ...(turn.durationSeconds != null && turn.durationSeconds >= 0
                      ? { durationMs: Math.round(turn.durationSeconds * 1000) }
                      : {}),
                    ...(turn.sessionTurnCount != null ? { numTurns: turn.sessionTurnCount } : {}),
                  };
                  yield {
                    type: 'done',
                    outcome: signal.aborted
                      ? 'cancelled'
                      : success
                        ? 'completed'
                        : 'failed',
                    ...(!signal.aborted && Object.keys(messageUsage).length ? { messageUsage } : {}),
                    ...(turn.outcome === 'denied'
                      ? { errorCode: 'native_permission_denied' }
                      : {}),
                  };
                  return;
                }
                if (signal.aborted) continue;
                const event = parseAgyStreamJsonLine(
                  JSON.stringify(frame.value),
                );
                if (!event) continue;
                const currentConversationId = session.nativeSessionId;
                const observed = event.kind === 'init' ? frame.value.conversation_id : event.conversationId || undefined;
                if (observed !== undefined) {
                  if (
                    typeof observed !== 'string' ||
                    !nativeKey.test(observed) ||
                    (session.nativeSessionId && session.nativeSessionId !== observed)
                  ) {
                    if (event.kind === 'init') {
                      yield { type: 'done', outcome: 'failed', errorCode: 'native_protocol_error' };
                      return;
                    }
                    throw new Error('Unexpected Antigravity native session');
                  }
                  if (event.kind === 'init') initConversationId = observed;
                  if (!session.nativeSessionId || (session.carrier === 'cli' && event.kind === 'init')) {
                    session.nativeSessionId = observed;
                    yield {
                      type: 'native_bound',
                      nativeSessionId: observed,
                    };
                  }
                }
                if (event.kind === 'result') {
                  if (hasTerminalResult) {
                    yield { type: 'done', outcome: 'failed', errorCode: 'native_protocol_error' };
                    return;
                  }
                  hasTerminalResult = true;
                }
                if (
                  !hasTerminalResult &&
                  currentConversationId &&
                  initConversationId === currentConversationId &&
                  event.conversationId === currentConversationId &&
                  event.kind === 'step' &&
                  event.stepType === 'checkpoint' &&
                  event.state === 'DONE' &&
                  Number.isSafeInteger(event.stepIndex) &&
                  event.stepIndex >= 0 &&
                  !checkpoints.has(event.stepIndex)
                ) {
                  checkpoints.add(event.stepIndex);
                  yield {
                    type: 'compaction_observed',
                    observation: {
                      eventId: `agy-native:${currentConversationId}:checkpoint:${event.stepIndex}`,
                      runtimeSessionId: currentConversationId,
                      evidenceRef: `agy_native_checkpoint:${currentConversationId}:${event.stepIndex}`,
                    },
                  };
                }
                events.push(event);
              }
            } finally {
              turns.delete(input.sessionId);
            }
          },
          cancel(input, context) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId)
              return { ok: false, code: 'turn_ended' };
            const session = sessions.get(input.sessionId);
            if (session?.carrier === 'acp' || session?.carrier === 'host-acp') {
              const acp = session.acp ?? context?.nativeRuntime?.acp;
              if (!acp) return { ok: false, code: 'turn_ended' };
              return acp.cancel(input.sessionId).then((cancelled) => {
                if (!cancelled) return { ok: false, code: 'turn_ended' };
                turn.controller.abort();
                return { ok: true };
              });
            }
            turn.controller.abort();
            return { ok: true };
          },
          release(input, context) {
            turns.get(input.sessionId)?.controller.abort();
            const session = sessions.get(input.sessionId);
            sessions.delete(input.sessionId);
            if (session?.carrier === 'acp') {
              return session.acp.release().then(() => ({ ok: true }));
            }
            if (session?.carrier === 'host-acp') {
              return context.nativeRuntime.acp.release(input.sessionId).then(() => ({ ok: true }));
            }
            return { ok: true };
          },
        },
        async stop() {
          for (const turn of turns.values()) turn.controller.abort();
          turns.clear();
          const stopping = Promise.allSettled([...sessions.values()].flatMap(({ acp }) => acp ? [acp.release()] : []));
          sessions.clear();
          await stopping;
        },
      };
    },
  };
}

export default { create };
