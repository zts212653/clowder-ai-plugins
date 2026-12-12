import { addAbortListener } from 'node:events';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';

const portMissing = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

async function* processFrames(child, signal) {
  let closing;
  const terminate = () => (closing ??= child.terminate());
  const cancel = addAbortListener(signal, () => void terminate().catch(() => {}));
  const stderr = (async () => {
    for await (const _chunk of child.stderr) {
      // Drained; Host retains sanitized stderr separately
    }
  })();
  const exit = Array.fromAsync(child.exit);
  void stderr.catch(() => {});
  void exit.catch(() => {});
  let terminal;
  try {
    for await (const record of readNdjson(child.stdout)) {
      signal.throwIfAborted();
      if (record.event === 'terminal') terminal = record;
      else yield record;
    }
    const [result] = await exit;
    await stderr;
    signal.throwIfAborted();
    if (result?.code !== 0 || result.signal !== null) {
      throw new Error('CodeAgent serve helper exited abnormally');
    }
    await terminate();
    if (terminal) yield terminal;
  } finally {
    cancel[Symbol.dispose]();
    await terminate();
  }
}

async function runSimpleHelper(runtime, sessionId, planId, signal) {
  const child = await runtime.openProcess({ hostSessionId: sessionId, planId }, signal);
  let stopping;
  const terminate = () => (stopping ??= child.terminate());
  const abort = addAbortListener(signal, () => void terminate().catch(() => {}));
  try {
    await child.endInput();
    const [rows, exits] = await Promise.all([
      Array.fromAsync(readNdjson(child.stdout)),
      Array.fromAsync(child.exit),
      (async () => {
        for await (const _chunk of child.stderr) {
        }
      })(),
    ]);
    signal.throwIfAborted();
    if (exits.length !== 1 || exits[0].code !== 0 || exits[0].signal !== null) {
      throw new Error(`CodeAgent helper (${planId}) failed`);
    }
    return rows;
  } finally {
    abort[Symbol.dispose]();
    await terminate();
  }
}

function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      let controlSeq = 0;

      return {
        actions: {
          describe: () => ({ title: 'CodeAgent' }),
          async detect(_input, context) {
            const runtime = context?.nativeRuntime;
            if (runtime?.openProcess) {
              const rows = await runSimpleHelper(runtime, 'detect', 'serve-detect', context.signal).catch(() => null);
              if (rows?.length === 1) return rows[0];
            }
            return (await runtime?.inspect?.(context.signal)) ?? portMissing;
          },
          async catalog(_input, context) {
            const runtime = context?.nativeRuntime;
            if (runtime?.openProcess) {
              const rows = await runSimpleHelper(runtime, 'catalog', 'serve-catalog', context.signal).catch(() => null);
              if (rows?.length === 1) return rows[0];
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
              const [row] = await runSimpleHelper(nativeRuntime, sessionId, 'local-history-list', signal);
              if (!row) throw new Error('CodeAgent native history unavailable');
              return row;
            }
            if (!nativeRuntime?.localSessions?.list) throw new Error('CodeAgent native history unavailable');
            return nativeRuntime.localSessions.list(limit, signal);
          },
          async inspectLocalSession({ sessionId }, { nativeRuntime, signal }) {
            if (nativeRuntime?.openProcess) {
              const [row] = await runSimpleHelper(nativeRuntime, sessionId, 'local-history-inspect', signal);
              if (!row) throw new Error('CodeAgent native history unavailable');
              return row;
            }
            if (!nativeRuntime?.localSessions?.inspect) throw new Error('CodeAgent native history unavailable');
            return nativeRuntime.localSessions.inspect(sessionId, signal);
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess) return { ok: false, code: 'failed', reason: portMissing.reason };
            if (!input.instructions.trim()) return { ok: false, code: 'failed', reason: 'CodeAgent identity is empty' };
            const expected = input.resume?.nativeSessionId;
            if (expected && !SESSION_ID_RE.test(expected)) {
              return { ok: false, code: 'resume_unavailable', reason: 'Invalid CodeAgent session ID' };
            }
            const { readOnly } = (await runtime.prepare?.({
              hostSessionId: input.sessionId,
              resumeNativeSessionId: expected,
              instructions: input.instructions,
            }, context.signal)) ?? {};
            const planId = readOnly ? 'serve-open-read-only' : 'serve-open';
            const [record] = await runSimpleHelper(runtime, input.sessionId, planId, context.signal);
            if (expected) {
              if (record?.event !== 'binding' || record.nativeSessionId !== expected) {
                return { ok: false, code: 'resume_unavailable', reason: record?.reason || '原 CodeAgent 会话不可用，历史已保留。' };
              }
            } else if (record?.event === 'failure') {
              return { ok: false, code: record.code || 'failed', reason: record.reason || 'CodeAgent unavailable' };
            }
            sessions.set(input.sessionId, { nativeSessionId: expected });
            return {
              ok: true,
              binding: expected ? { state: 'bound', nativeSessionId: expected } : { state: 'pending_first_input' },
            };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!session || !runtime?.openProcess || turns.has(input.sessionId)) {
              throw new Error('CodeAgent session unavailable');
            }
            const controller = new AbortController();
            const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
            const { readOnly } = (await runtime.prepare?.({ hostSessionId: input.sessionId }, signal)) ?? {};
            const planId = readOnly ? 'serve-turn-read-only' : 'serve-turn';
            const child = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, signal);
            const turn = { invocationId: input.invocationId, controller, child };
            turns.set(input.sessionId, turn);

            let hasOutput = false;
            let boundConfirmed = false;
            try {
              for await (const record of processFrames(child, signal)) {
                if (record.event === 'failure') {
                  if (!signal.aborted) {
                    yield {
                      type: 'error',
                      code: record.code || 'codeagent_serve_failed',
                      message: record.message || record.reason || 'CodeAgent serve 调用失败。',
                      disposition: 'terminal',
                    };
                  }
                  yield {
                    type: 'done',
                    outcome: signal.aborted ? 'cancelled' : 'failed',
                    ...(record.code && !signal.aborted ? { errorCode: record.code } : {}),
                  };
                  return;
                }
                if (record.event === 'codeagent_bound') {
                  const prior = session.nativeSessionId;
                  if (prior && prior !== record.nativeSessionId) {
                    throw new Error('CodeAgent serve did not restore its exact session');
                  }
                  session.nativeSessionId = record.nativeSessionId;
                  boundConfirmed = true;
                  await runtime.recordPreparedInput?.(
                    {
                      nativeInstructions: record.nativeInstructions,
                      ...(record.appendInstructions && { appendInstructions: record.appendInstructions }),
                      declaredServerNames: record.declaredServerNames,
                    },
                    signal,
                  );
                  if (!prior) yield { type: 'native_bound', nativeSessionId: record.nativeSessionId };
                  await child.writeFrozenInput();
                  continue;
                }
                if (!boundConfirmed || signal.aborted) continue;
                if (record.event === 'output' && record.text) {
                  hasOutput = true;
                  yield { type: 'output', text: record.text };
                } else if (record.event === 'thinking' && record.text) {
                  yield { type: 'thinking', text: record.text };
                } else if (record.event === 'tool_call') {
                  hasOutput = true;
                  yield {
                    type: 'tool_call',
                    callId: record.callId,
                    name: record.name,
                    input: record.input ?? {},
                  };
                } else if (record.event === 'tool_result') {
                  hasOutput = true;
                  yield {
                    type: 'tool_result',
                    callId: record.callId,
                    status: record.status === 'error' ? 'error' : 'ok',
                    ...(record.output ? { output: record.output } : {}),
                  };
                } else if (record.event === 'terminal') {
                  await child.endInput?.().catch(() => {});
                  if (record.error && !signal.aborted) {
                    yield {
                      type: 'error',
                      code: 'codeagent_serve_error',
                      message: record.error,
                      disposition: 'terminal',
                    };
                  }
                  const canceled = signal.aborted || record.stopReason === 'cancelled';
                  const completed = record.finalResponse && record.stopReason !== 'error' && hasOutput;
                  yield {
                    type: 'done',
                    outcome: canceled ? 'cancelled' : completed ? 'completed' : 'failed',
                    ...(record.usage ? { messageUsage: record.usage } : {}),
                  };
                  return;
                }
              }
            } catch (error) {
              if (!signal.aborted) throw error;
            } finally {
              turns.delete(input.sessionId);
            }
            yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
          },
          async compact({ sessionId }, { nativeRuntime, signal }) {
            if (!nativeRuntime?.openProcess || !nativeRuntime.publishCompaction) {
              throw new Error('CodeAgent compaction is unavailable');
            }
            const rows = await runSimpleHelper(nativeRuntime, sessionId, 'serve-compact', signal);
            const markerRow = rows.find((r) => r.event === 'compaction');
            const completed = rows.some((r) => r.event === 'compacted');
            if (!completed || !markerRow?.marker) {
              throw new Error('CodeAgent compaction did not complete');
            }
            const observed = {
              eventId: `codeagent_serve:${sessionId}:${markerRow.marker}`,
              runtimeSessionId: sessionId,
              evidenceRef: `codeagent/serve/${sessionId}/${markerRow.marker}`,
            };
            await nativeRuntime.publishCompaction(observed, signal);
            return observed;
          },
          async cancel(input) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
            // Forward the control frame so the helper can call /abort on the native server and
            // end the turn from the native terminal event; only kill the process if that fails.
            if (typeof turn.child?.write === 'function') {
              try {
                await turn.child.write(
                  Buffer.from(JSON.stringify({ id: ++controlSeq, method: 'cancel', params: {} }) + '\n'),
                );
                await turn.child.endInput?.();
                return { ok: true };
              } catch {
                // Fall through to abort controller
              }
            }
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
