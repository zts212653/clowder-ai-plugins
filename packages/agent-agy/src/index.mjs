import { basename, dirname } from 'node:path';
import { streamAgyAcpTurn } from './acp-turn.mjs';
import {
  encodeAgyStreamJsonUserMessage,
  parseAgyStreamJsonLine,
  summarizeAgyStreamJsonTurn,
} from './agy-stream-json-parser.mjs';

const unsupported = { status: 'unsupported' };
const unavailable = {
  status: 'unavailable',
  reason: 'native_runtime_port_unavailable',
};
const nativeKey = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      return {
        actions: {
          describe: () => ({
            protocolVersion: 1,
            label: 'Antigravity',
            capabilities: {
              resume: { status: 'supported', data: { mode: 'native' } },
              tools: { status: 'unknown', reason: 'host_launch_policy' },
              login: unsupported,
              input: unsupported,
              inspectInput: unsupported,
              compact: unsupported,
              modelCatalog: { status: 'unknown', reason: 'not_reported' },
              quota: { status: 'unknown', reason: 'not_reported' },
            },
          }),
          async detect(_input, context) {
            const state =
              (await context?.nativeRuntime?.inspect?.(context.signal)) ??
              unavailable;
            return { candidates: [{ id: 'agy', label: 'Antigravity', state }] };
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.acp && !runtime?.prepare)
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
              const opened = await runtime.acp.open(
                { hostSessionId: input.sessionId, resumeNativeSessionId: nativeSessionId },
                context.signal,
              );
              if (!opened.ok)
                return { ok: false, code: opened.code, reason: 'Antigravity ACP session unavailable' };
              if (!nativeKey.test(opened.nativeSessionId) || (nativeSessionId && opened.nativeSessionId !== nativeSessionId)) {
                await runtime.acp.release(input.sessionId);
                return { ok: false, code: nativeSessionId ? 'resume_unavailable' : 'failed', reason: 'Unexpected Antigravity ACP session' };
              }
              sessions.set(input.sessionId, { carrier: 'acp', nativeSessionId: opened.nativeSessionId });
              return { ok: true, binding: { state: 'bound', nativeSessionId: opened.nativeSessionId } };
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
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!session || turns.has(input.sessionId) || (session.carrier === 'acp' ? !runtime?.acp : !runtime?.run))
              throw new Error('Antigravity session unavailable');
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            turns.set(input.sessionId, {
              invocationId: input.invocationId,
              controller,
            });
            if (session.carrier === 'acp') {
              try {
                yield* streamAgyAcpTurn(runtime.acp, input, session.nativeSessionId, signal);
              } finally {
                turns.delete(input.sessionId);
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
            try {
              const stream = await runtime.run(
                {
                  hostSessionId: input.sessionId,
                  args,
                  stdin: encodeAgyStreamJsonUserMessage(input.prompt) + '\n',
                },
                signal,
              );
              for await (const frame of stream) {
                if (frame.kind === 'exit') {
                  const turn = summarizeAgyStreamJsonTurn(events);
                  const success =
                    frame.code === 0 &&
                    turn.outcome === 'ok' &&
                    Boolean(session.nativeSessionId);
                  if (success && !signal.aborted)
                    yield { type: 'output', text: turn.finalText };
                  const usage = turn.turnUsage;
                  const messageUsage = usage && {
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                    cacheReadTokens: usage.cacheReadTokens,
                    totalTokens: usage.totalTokens,
                  };
                  yield {
                    type: 'done',
                    outcome: signal.aborted
                      ? 'cancelled'
                      : success
                        ? 'completed'
                        : 'failed',
                    ...(messageUsage ? { messageUsage } : {}),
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
                if (event.conversationId) {
                  if (
                    !nativeKey.test(event.conversationId) ||
                    (session.nativeSessionId &&
                      session.nativeSessionId !== event.conversationId)
                  ) {
                    throw new Error('Unexpected Antigravity native session');
                  }
                  if (!session.nativeSessionId) {
                    session.nativeSessionId = event.conversationId;
                    yield {
                      type: 'native_bound',
                      nativeSessionId: event.conversationId,
                    };
                  }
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
            if (sessions.get(input.sessionId)?.carrier === 'acp') {
              const acp = context?.nativeRuntime?.acp;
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
              if (!context?.nativeRuntime?.acp) return {ok: false, code: 'failed'};
              return context.nativeRuntime.acp.release(input.sessionId).then(() => ({ ok: true }));
            }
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
