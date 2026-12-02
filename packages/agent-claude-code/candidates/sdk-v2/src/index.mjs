import { addAbortListener } from 'node:events';
import { createSdkProcess } from './host-process.mjs';

const nativeIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function createClaudeSdkAdapter(query) {
  const sessions = new Map();
  const activeTurns = new Map();
  return {
    actions: {
      describe: () => ({ title: 'Claude Code SDK Candidate' }),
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
        const turn = { invocationId: input.invocationId, controller, child: undefined };
        activeTurns.set(input.sessionId, turn);
        const resume = session.nativeId;
        let queryStream;
        let initialized = false;
        let result;
        let idle = false;
        let exit;
        let errorCode = 'claude_sdk_turn_failed';
        try {
          signal.throwIfAborted();
          queryStream = query({
            prompt: (async function* () {
              yield { type: 'user', session_id: resume ?? '', message: { role: 'user', content: input.prompt }, parent_tool_use_id: null };
            })(),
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
          for await (const event of queryStream) {
            if (signal.aborted) break;
            if (event.type === 'system' && event.subtype === 'init') {
              const id = event.session_id;
              if (typeof id !== 'string' || !nativeIdPattern.test(id) || (session.nativeId && session.nativeId !== id)) {
                errorCode = 'claude_sdk_native_session_mismatch';
                break;
              }
              const firstBinding = !session.nativeId;
              session.nativeId = id;
              initialized = true;
              if (firstBinding) yield { type: 'native_bound', nativeSessionId: id };
              continue;
            }
            if (!initialized) continue;
            if (event.session_id && event.session_id !== session.nativeId) {
              errorCode = 'claude_sdk_native_session_mismatch';
              break;
            }
            if (event.type === 'assistant') {
              for (const content of event.message.content) {
                if (content.type === 'text' && content.text) yield { type: 'output', text: content.text };
              }
            } else if (event.type === 'result') {
              result = event;
            } else if (event.type === 'system' && event.subtype === 'session_state_changed' && event.state === 'idle') {
              idle = true;
              if (result) break;
            }
          }
        } catch {
          // Provider exceptions may contain private process or account details.
        } finally {
          cancellation[Symbol.dispose]();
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
        if (!initialized || !idle || result?.subtype !== 'success' || result.is_error || exit?.code !== 0) {
          yield { type: 'done', outcome: 'failed', errorCode };
          return;
        }
        const messageUsage = Object.fromEntries([
          ['inputTokens', result.usage?.input_tokens],
          ['outputTokens', result.usage?.output_tokens],
        ].filter(([, count]) => Number.isSafeInteger(count) && count >= 0));
        yield { type: 'done', outcome: 'completed', messageUsage };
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
