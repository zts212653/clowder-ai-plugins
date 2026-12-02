import { addAbortListener } from 'node:events';
import { createSdkProcess } from './host-process.mjs';
import { ClaudeSdkTurnInputState, consumedClientInputIds, createSdkUserMessage } from './turn-input-state.ts';

const nativeIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function createClaudeSdkAdapter(query) {
  const sessions = new Map();
  const activeTurns = new Map();
  return {
    actions: {
      describe: () => ({ title: 'Claude Code SDK Candidate', input: { readReceipt: true } }),
      async detect(_input, context) {
        const state = await context?.nativeRuntime?.inspect?.(context.signal);
        if (!state) return { status: 'unavailable' };
        return state.version ? { status: state.status, version: state.version } : { status: state.status };
      },
      openSession(input) {
        if (!input.instructions.trim() || activeTurns.has(input.sessionId)) {
          return { ok: false, code: 'failed', reason: 'Claude SDK session is unavailable' };
        }
        const nativeId = input.resume?.nativeSessionId;
        if (nativeId && !nativeIdPattern.test(nativeId)) {
          return { ok: false, code: 'resume_unavailable', reason: 'Invalid Claude SDK session ID' };
        }
        sessions.set(input.sessionId, { ...input, nativeId });
        // The v2 Host projects its requested binding. The SDK must confirm it before any output escapes.
        return { ok: true, binding: nativeId ? { state: 'bound', nativeSessionId: nativeId } : { state: 'pending_first_input' } };
      },
      async *startTurn(input, context) {
        const runtime = context?.nativeRuntime;
        const session = sessions.get(input.sessionId);
        if (!runtime?.openProcess || !session || activeTurns.has(input.sessionId)) {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_session_unavailable' };
          return;
        }
        const controller = new AbortController();
        if (context.signal.aborted) controller.abort(context.signal.reason);
        const cancellation = addAbortListener(context.signal, () => controller.abort(context.signal.reason));
        const signal = controller.signal;
        const turn = {
          invocationId: input.invocationId,
          controller,
          child: undefined,
          inputs: new ClaudeSdkTurnInputState(),
          deliveries: new Map(),
          receipts: new Map(),
        };
        const cancelInput = addAbortListener(signal, () => turn.inputs.close());
        activeTurns.set(input.sessionId, turn);
        const resume = session.nativeId;
        let queryStream;
        let failed = false;
        const messageUsage = {};
        let settled = false;
        let exit;
        let errorCode = 'claude_sdk_turn_failed';
        try {
          signal.throwIfAborted();
          queryStream = query({
            prompt: turn.inputs.input,
            options: {
              abortController: controller,
              cwd: session.cwd,
              pathToClaudeCodeExecutable: 'claude',
              env: { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
              systemPrompt: { type: 'custom', prompt: session.instructions, snapshot: false },
              model: session.model,
              effort: session.effort,
              ...(resume ? { resume } : {}),
              tools: [],
              mcpServers: {},
              strictMcpConfig: true,
              settingSources: [],
              permissionMode: 'plan',
              spawnClaudeCodeProcess({ args, signal: spawnSignal }) {
                if (turn.child) throw new Error('Claude SDK requested more than one process');
                turn.child = createSdkProcess(() => runtime.openProcess({ hostSessionId: input.sessionId, args }, spawnSignal));
                return turn.child.process;
              },
            },
          });
          turn.inputs.push(createSdkUserMessage(input.prompt, resume ?? ''));
          for await (const event of queryStream) {
            if (signal.aborted && !turn.initialized) break;
            if (event.type === 'system' && event.subtype === 'init') {
              const id = event.session_id;
              if (typeof id !== 'string' || !nativeIdPattern.test(id) || (session.nativeId && session.nativeId !== id)) {
                errorCode = 'claude_sdk_native_session_mismatch';
                break;
              }
              const firstBinding = !session.nativeId;
              session.nativeId = id;
              turn.initialized = true;
              if (firstBinding && !signal.aborted) yield { type: 'native_bound', nativeSessionId: id };
              continue;
            }
            if (!turn.initialized) continue;
            if (event.session_id && event.session_id !== session.nativeId) {
              errorCode = 'claude_sdk_native_session_mismatch';
              break;
            }
            for (const uuid of consumedClientInputIds(event)) {
              const deliveryId = turn.receipts.get(uuid);
              if (deliveryId !== undefined) {
                turn.receipts.delete(uuid);
                yield { type: 'input_read', deliveryId };
              }
            }
            if (signal.aborted) break;
            turn.inputs.observeSessionState(event);
            if (event.type === 'assistant') {
              for (const content of event.message.content) {
                if (content.type === 'text' && content.text) yield { type: 'output', text: content.text };
              }
            } else if (event.type === 'result') {
              failed ||= event.subtype !== 'success' || event.is_error === true;
              [
                ['inputTokens', event.usage?.input_tokens],
                ['outputTokens', event.usage?.output_tokens],
              ].forEach(([key, count]) => {
                if (Number.isSafeInteger(count) && count >= 0) messageUsage[key] = (messageUsage[key] ?? 0) + count;
              });
              turn.inputs.settleResult(event);
            }
            if (!turn.inputs.isAccepting) {
              settled = true;
              break;
            }
          }
        } catch {
          // Provider exceptions may contain private process or account details.
        } finally {
          cancellation[Symbol.dispose]();
          cancelInput[Symbol.dispose]();
          turn.inputs.close();
          queryStream?.close();
          exit = await turn.child?.exited.catch(() => undefined);
          activeTurns.delete(input.sessionId);
        }
        if (turn.child && !exit) {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_exit_unconfirmed' };
          return;
        }
        if (signal.aborted) {
          yield { type: 'done', outcome: 'cancelled' };
          return;
        }
        if (!turn.initialized || !settled || failed || exit?.code !== 0) {
          yield { type: 'done', outcome: 'failed', errorCode };
          return;
        }
        yield { type: 'done', outcome: 'completed', messageUsage };
      },
      input({ sessionId, invocationId, deliveryId, text, images, force }) {
        if (force || images?.length) return { status: 'unsupported' };
        const turn = activeTurns.get(sessionId);
        if (!turn?.initialized || turn.invocationId !== invocationId ||
            turn.controller.signal.aborted || !turn.inputs.isAccepting)
          return { status: 'turn_ended' };
        if (!text.trim()) return { status: 'rejected', reason: 'invalid_input' };
        if (turn.deliveries.has(deliveryId))
          return turn.deliveries.get(deliveryId) === text
            ? { status: 'accepted' }
            : { status: 'rejected', reason: 'invalid_input' };
        const message = createSdkUserMessage(text, sessions.get(sessionId).nativeId);
        if (!turn.inputs.push(message)) return { status: 'turn_ended' };
        turn.deliveries.set(deliveryId, text);
        turn.receipts.set(message.uuid, deliveryId);
        return { status: 'accepted' };
      },
      cancel(input) {
        const turn = activeTurns.get(input.sessionId);
        if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
        turn.controller.abort();
        return { ok: true };
      },
      async release(input) {
        const turn = activeTurns.get(input.sessionId);
        turn?.controller.abort();
        const exit = await turn?.child?.exited.catch(() => undefined);
        if (turn?.child && !exit) return { ok: false, code: 'failed', reason: 'Claude SDK process exit is unavailable' };
        sessions.delete(input.sessionId);
        return { ok: true };
      },
    },
    async stop() {
      const turns = [...activeTurns.values()];
      for (const turn of turns) turn.controller.abort();
      await Promise.allSettled(turns.map((turn) => turn.child?.exited));
      sessions.clear();
    },
  };
}

export default {
  create: () => ({
    async start() {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      return createClaudeSdkAdapter(query);
    },
  }),
};
