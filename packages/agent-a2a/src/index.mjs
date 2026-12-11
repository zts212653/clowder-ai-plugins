import { randomUUID } from 'node:crypto';

const taskStates = new Map([
  ['TASK_STATE_SUBMITTED', 'submitted'],
  ['TASK_STATE_WORKING', 'working'],
  ['TASK_STATE_COMPLETED', 'completed'],
  ['TASK_STATE_FAILED', 'failed'],
  ['TASK_STATE_CANCELED', 'canceled'],
  ['TASK_STATE_INPUT_REQUIRED', 'input-required'],
]);

function textFromParts(parts = []) {
  return parts.filter((part) => part.type === 'text' && part.text).map((part) => part.text).join('\n');
}

function* taskEvents(task) {
  const status = task?.status;
  const state = typeof status === 'string' ? taskStates.get(status) ?? status.toLowerCase().replaceAll('_', '-') : undefined;
  if (state === 'completed') {
    let hasOutput = false;
    for (const artifact of task.artifacts ?? []) {
      const text = textFromParts(artifact.parts);
      if (text) {
        hasOutput = true;
        yield { type: 'output', text };
      }
      for (const part of artifact.parts ?? []) {
        if (part.type === 'file' && part.file) {
          hasOutput = true;
          yield { type: 'output', text: `[File: ${part.file.name} (${part.file.mimeType})]` };
        }
      }
    }
    if (!hasOutput) {
      const text = textFromParts(task.history?.findLast((message) => message.role === 'agent')?.parts);
      if (text) yield { type: 'output', text };
    }
    yield { type: 'done', outcome: 'completed' };
    return;
  }
  if (state === 'input-required') yield { type: 'status', detail: 'A2A agent requires additional input' };
  const message = state === 'failed'
    ? 'A2A task failed'
    : `A2A task status ${state ?? 'unknown'} does not confirm successful completion; remote task termination is unconfirmed`;
  yield* failed('a2a_task_failed', message);
}

function* failed(code, message) {
  yield { type: 'error', code, message: message.slice(0, 8192), disposition: 'terminal' };
  yield { type: 'done', outcome: 'failed', errorCode: code };
}

export default {
  create() {
    return {
      start() {
        const sessions = new Set();
        const turns = new Map();
        return {
          actions: {
            'a2a.describe': () => ({ title: '远端智能体接入（A2A）' }),
            'a2a.detect': (input, context) => {
              // The Host binds the remote endpoint only for configured members. Until
              // that signal reaches detection, a zero-config endpoint must not look ready.
              const configured = input?.endpointConfigured === true ||
                context?.nativeRuntime?.endpointConfigured === true ||
                typeof context?.nativeRuntime?.requestJson === 'function' ||
                (typeof input?.endpoint === 'string' && input.endpoint.trim() !== '');
              return {
                status: 'ready',
                requiresSetup: !configured,
                onboardingEligible: configured,
                defaultCarrier: 'cli',
                supportedCarriers: ['cli'],
                supportsNativeTool: false,
                capabilities: { carriers: ['cli'] },
                ...(!configured && {
                  setupTarget: 'inline',
                  setupHint: '请先在成员客户端设置中填写远端智能体 A2A 端点地址（URL），保存后再重新检测。',
                }),
              };
            },
            'a2a.openSession'({ sessionId, resume }) {
              if (resume) {
                return { ok: false, code: 'resume_unavailable', reason: 'HTTP A2A tasks expose no reusable session' };
              }
              sessions.add(sessionId);
              return { ok: true, binding: { state: 'pending_first_input' } };
            },
            async *'a2a.startTurn'({ sessionId, invocationId, prompt }, context) {
              if (!sessions.has(sessionId) || turns.has(sessionId) || !context?.nativeRuntime?.requestJson) {
                yield* failed('a2a_unavailable', 'HTTP A2A session or admitted HTTP transport is unavailable');
                return;
              }
              const turn = { invocationId, controller: new AbortController(), remoteTaskId: undefined };
              const signal = AbortSignal.any([context.signal, turn.controller.signal]);
              turns.set(sessionId, turn);
              try {
                signal.throwIfAborted();
                const requestId = randomUUID();
                const body = {
                  jsonrpc: '2.0',
                  id: requestId,
                  method: 'tasks/send',
                  params: { id: requestId, message: { role: 'user', parts: [{ type: 'text', text: prompt }] } },
                };
                turn.remoteTaskId = body.params.id;
                const { status, statusText, payload } = await context.nativeRuntime.requestJson({ requestId, body }, signal);
                signal.throwIfAborted();
                if (status < 200 || status >= 300) {
                  yield* failed('a2a_http_error', `A2A request failed: ${status} ${statusText}`);
                } else if (payload?.id != null && payload.id !== requestId) {
                  yield* failed('a2a_rpc_error', 'A2A response belongs to a different task');
                } else if (payload?.error) {
                  yield* failed('a2a_rpc_error', `A2A RPC error: ${payload.error.message} (code: ${payload.error.code})`);
                } else if (!payload?.result) {
                  yield* failed('a2a_rpc_error', 'A2A response missing result');
                } else {
                  yield* taskEvents(payload.result);
                }
              } catch {
                if (!signal.aborted) {
                  yield* failed('a2a_connection_error', 'A2A connection error');
                  return;
                }
                const message = turn.remoteTaskId
                  ? 'A2A local wait cancelled; remote task termination is unconfirmed'
                  : 'A2A cancelled before remote dispatch';
                yield { type: 'error', code: 'a2a_cancelled', message, disposition: 'terminal' };
                if (turn.remoteTaskId)
                  yield {
                    type: 'diagnostics',
                    diagnostics: {
                      cancellationDiagnostics: {
                        localWaitCancelled: true,
                        remoteTermination: 'unconfirmed',
                        remoteExecution: { kind: 'a2a_task', id: turn.remoteTaskId },
                      },
                    },
                  };
                yield { type: 'done', outcome: 'cancelled' };
              } finally {
                turns.delete(sessionId);
              }
            },
            'a2a.cancel'({ sessionId, invocationId }) {
              const turn = turns.get(sessionId);
              if (!turn || turn.invocationId !== invocationId) return { ok: false, code: 'turn_ended' };
              turn.controller.abort();
              return turn.remoteTaskId ? { ok: false, code: 'unsupported' } : { ok: true };
            },
            'a2a.release'({ sessionId }) {
              sessions.delete(sessionId);
              turns.get(sessionId)?.controller.abort();
              return { ok: true };
            },
          },
          stop() {
            sessions.clear();
            for (const turn of turns.values()) turn.controller.abort();
          },
        };
      },
    };
  },
};
