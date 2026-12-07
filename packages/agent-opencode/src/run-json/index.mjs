import { addAbortListener } from 'node:events';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { normalizeOpenCodeEvent } from './opencode-event-parser.mjs';
import { buildOpenCodeLaunchArguments } from './opencode-launch-arguments.mjs';

const nativeIdPattern = /^ses_[a-zA-Z0-9]+$/;
const unavailable = { ok: false, code: 'resume_unavailable', reason: 'OpenCode native session unavailable' };
const diagnostics = {
  resume_unavailable: unavailable.reason,
  session_busy: 'OpenCode session is in use. Finish the active run and retry this session.',
  opencode_native_failed: 'OpenCode native turn failed',
  opencode_native_exit_unconfirmed: 'OpenCode native process exit is unconfirmed',
};

function terminate(turn) {
  if (turn.termination) return turn.termination;
  if (!turn.process || turn.exited) return;
  return (turn.termination = turn.process.terminate());
}

const finalizerPrompt =
  'The previous OpenCode turn stopped after a tool call. Do not call any tools. Use the result already in this session to write the final answer. If the result is insufficient, state the limitation.';

async function* runProcess(session, turn, input, context, signal, { args, finalizer = false }) {
  const expected = session.nativeId;
  let bound;
  let usage;
  let failure;
  let trailingTool = false;
  const buffered = [];
  turn.process = undefined;
  turn.exited = false;
  turn.termination = undefined;

  try {
    signal.throwIfAborted();
    const process = await context.nativeRuntime.openProcess({ hostSessionId: input.sessionId, args }, signal);
    turn.process = process;
    const stderr = Readable.from(process.stderr, { objectMode: false });
    // Drain private diagnostics without making them part of the agent stream.
    stderr.on('error', () => {}).resume();
    const exit = (async () => {
      for await (const state of process.exit) {
        turn.exited = true;
        return state;
      }
    })();
    void exit.catch(() => undefined);
    signal.throwIfAborted();
    await process.endInput();

    const stdout = Readable.from(process.stdout, { objectMode: false });
    const lines = createInterface({ input: stdout, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        signal.throwIfAborted();
        if (!line.trim()) continue;
        const frame = JSON.parse(line);
        const event = normalizeOpenCodeEvent(frame);
        if (event.kind === 'error' || (finalizer && event.kind === 'tool')) {
          failure = expected && !bound ? 'resume_unavailable' : 'opencode_native_failed';
          break;
        }
        const observed = frame?.sessionID;
        if (observed !== undefined) {
          if (
            typeof observed !== 'string' ||
            !nativeIdPattern.test(observed) ||
            ((bound ?? expected) && (bound ?? expected) !== observed)
          ) {
            failure = expected && !bound ? 'resume_unavailable' : 'opencode_native_failed';
            break;
          }
          if (!bound) {
            bound = observed;
            session.nativeId = observed;
            if (!expected) yield { type: 'native_bound', nativeSessionId: observed };
          }
        }
        if (!bound) continue;
        if (event.kind === 'text') {
          if (event.text.trim()) trailingTool = false;
          if (finalizer) buffered.push(event.text);
          else yield { type: 'output', text: event.text };
        } else if (event.kind === 'usage') usage = event.usage;
        else if (event.kind === 'tool') {
          trailingTool = true;
          const callId = frame.part?.callID ?? frame.part?.id;
          if (typeof callId === 'string' && callId) {
            yield { type: 'tool_call', callId, name: event.name, input: event.input };
            const state = frame.part?.state;
            if (state?.status === 'completed' || state?.status === 'error') {
              const output = state.status === 'completed' ? state.output : state.error;
              yield {
                type: 'tool_result',
                callId,
                status: state.status === 'completed' ? 'ok' : 'error',
                ...(typeof output === 'string' && output ? { output: output.slice(0, 8192) } : {}),
              };
            }
          }
        }
      }
    } finally {
      lines.close();
      stdout.destroy();
    }
    if (!failure) {
      const result = await exit;
      if (!result) failure = 'opencode_native_exit_unconfirmed';
      else if (result.code !== 0 || result.signal !== null || !bound) {
        failure = expected && !bound ? 'resume_unavailable' : 'opencode_native_failed';
      }
    }
  } catch (error) {
    const code = error?.code;
    failure ??= ['session_busy', 'resume_unavailable', 'opencode_native_exit_unconfirmed'].includes(code)
      ? code
      : 'opencode_native_failed';
  } finally {
    try {
      await terminate(turn);
    } catch {
      failure = 'opencode_native_exit_unconfirmed';
    }
  }
  return { failure, usage, trailingTool, text: buffered.join('') };
}

async function* runTurn(session, input, context) {
  const turn = { invocationId: input.invocationId, controller: new AbortController() };
  session.turn = turn;
  const signal = AbortSignal.any([context.signal, turn.controller.signal]);
  const cancellation = addAbortListener(signal, () => void terminate(turn)?.catch(() => undefined));
  let failure;
  let usage;

  try {
    const model = input.model ?? session.model;
    const native = context.nativeRuntime;
    const prepared = await native.prepare?.({ hostSessionId: input.sessionId }, signal);
    const readOnly = prepared?.readOnly === true;
    const { args } = buildOpenCodeLaunchArguments({
      prompt: input.prompt,
      sessionId: session.nativeId,
      model,
      transportArgs: ['--standalone'],
      readOnly,
      readOnlyAgent: 'cat-cafe-read-only',
      approvalFlag: readOnly ? undefined : '--auto',
    });
    const primary = yield* runProcess(session, turn, input, context, signal, { args });
    failure = primary.failure;
    usage = primary.usage;
    if (!signal.aborted && !failure && primary.trailingTool && session.nativeId) {
      const final = prepared
        ? yield* runProcess(session, turn, input, context, signal, {
            args: buildOpenCodeLaunchArguments({
              prompt: finalizerPrompt,
              sessionId: session.nativeId,
              model,
              transportArgs: ['--standalone'],
              readOnly: true,
              readOnlyAgent: 'cat-cafe-no-tool-finalizer',
            }).args,
            finalizer: true,
          })
        : undefined;
      if (final?.failure === 'opencode_native_exit_unconfirmed') failure = final.failure;
      if (!signal.aborted && !failure) {
        yield {
          type: 'output',
          textMode: 'replace',
          text:
            final && !final.failure && final.text.trim()
              ? final.text
              : 'OpenCode stopped after a tool call and did not produce a final answer.',
        };
      }
    }
  } catch {
    failure = 'opencode_native_failed';
  } finally {
    cancellation[Symbol.dispose]();
    session.turn = undefined;
  }

  if (failure === 'opencode_native_exit_unconfirmed' || (!signal.aborted && failure)) {
    yield { type: 'error', code: failure, message: diagnostics[failure], disposition: 'terminal' };
    yield { type: 'done', outcome: 'failed', errorCode: failure };
  } else if (signal.aborted) yield { type: 'done', outcome: 'cancelled' };
  else yield { type: 'done', outcome: 'completed', ...(usage ? { messageUsage: usage } : {}) };
}

function create() {
  return {
    start() {
      const sessions = new Map();
      return {
        actions: {
          describe: () => ({ title: 'OpenCode Run JSON', applies: { prompt: 'restart', tools: 'restart', model: 'restart', options: 'restart' } }),
          async detect(_input, context) {
            return await context?.nativeRuntime?.inspect?.(context.signal) ?? { status: 'unavailable' };
          },
          async openSession(input) {
            if (sessions.has(input.sessionId)) return { ok: false, code: 'failed', reason: 'OpenCode Host session already exists' };
            const expected = input.resume?.nativeSessionId;
            if (expected !== undefined && !nativeIdPattern.test(expected)) return unavailable;
            sessions.set(input.sessionId, { nativeId: expected, model: input.model });
            return { ok: true, binding: expected ? { state: 'bound', nativeSessionId: expected } : { state: 'pending_first_input' } };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            if (!session || session.turn || !context?.nativeRuntime?.openProcess) {
              yield { type: 'done', outcome: 'failed', errorCode: 'opencode_native_failed' };
              return;
            }
            yield* runTurn(session, input, context);
          },
          async cancel({ sessionId, invocationId }) {
            const turn = sessions.get(sessionId)?.turn;
            if (!turn || turn.invocationId !== invocationId) return { ok: false, code: 'turn_ended' };
            turn.controller.abort();
            try {
              await terminate(turn);
              return { ok: true };
            } catch {
              return { ok: false, code: 'failed' };
            }
          },
          async release({ sessionId }) {
            const turn = sessions.get(sessionId)?.turn;
            sessions.delete(sessionId);
            turn?.controller.abort();
            try {
              if (turn) await terminate(turn);
              return { ok: true };
            } catch {
              return { ok: false, code: 'failed', reason: diagnostics.opencode_native_exit_unconfirmed };
            }
          },
        },
        async stop() {
          const active = [...sessions.values()].flatMap(({ turn }) => turn ? [turn] : []);
          sessions.clear();
          active.forEach(({ controller }) => controller.abort());
          await Promise.all(active.map(terminate));
        },
      };
    },
  };
}

export default { create };
