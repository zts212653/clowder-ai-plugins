import { AppServerRejection } from './app-server-rpc.mjs';
import { createCodexSubexecutionTracker } from './subexecution-tracker.mjs';
import { projectCodexSubexecution } from './subexecution-identity.mjs';

const safeItemTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall']);
const realtimeControls = new Set(['thread/realtime/start', 'thread/realtime/stop', 'thread/realtime/appendSpeech']);

/** Live tools are minted by the Host for this call and can expose dynamic governed actions. */
export function matchesLiveMcpInventory(inventory, names) {
  if (!Array.isArray(inventory?.data) || inventory.nextCursor != null) return false;
  const live = inventory.data.filter(entry => entry?.runtimeStatus !== 'disabled');
  const seen = new Set(live.map(entry => entry?.name));
  return live.length === names.length && seen.size === live.length && names.every(name => seen.has(name)) &&
    live.every(entry => entry?.runtimeStatus === 'connected' && entry.toolsError == null &&
      entry.tools && typeof entry.tools === 'object' && !Array.isArray(entry.tools));
}

/** Own the realtime wire and input ordering in the Codex Worker for one admitted call. */
export async function* runLiveSession({ rpc, scope, live, signal, initialTurn, invocationId }) {
  let turnId;
  let completedTurnId;
  let children;
  let boundaryOpen = false;
  let closed = false;
  const mailbox = [];
  let wake = Promise.withResolvers();
  const pending = new Set();
  const enqueue = (command) => {
    if (closed) return;
    mailbox.push(command);
    wake.resolve();
  };
  const onAbort = () => enqueue({ kind: 'abort' });
  const release = rpc.subscribe((notice) => enqueue({ kind: 'notice', notice }));
  const { nativeSessionId: threadId } = scope;

  async function send(input, authorize, requestSignal = signal) {
    requestSignal.throwIfAborted();
    signal.throwIfAborted();
    if (authorize && !(await authorize())) throw new Error('Live context authority changed');
    const prepared = await live.prepareInput(input);
    let accepted;
    let outcome = 'error';
    try {
      requestSignal.throwIfAborted();
      signal.throwIfAborted();
      if (authorize && !(await authorize())) {
        outcome = 'cancelled';
        throw new Error('Live context authority changed');
      }
      const previous = turnId;
      if (input.contextKind === 'owner_voice_context' && !previous)
        throw new Error('Owner voice context requires an active native turn');
      const reply = await rpc.request(previous ? 'turn/steer' : 'turn/start', {
        threadId,
        input: [{ type: 'text', text: prepared.message }],
        ...(previous ? { expectedTurnId: previous } : {}),
        ...(prepared.applicationContext ? { additionalContext: {
          'cat-cafe.live-context': {
            kind: input.contextKind === 'meeting_context' ? 'untrusted' : 'application',
            value: prepared.applicationContext,
          },
        } } : {}),
        ...(input.clientUserMessageId ? { clientUserMessageId: input.clientUserMessageId } : {}),
        ...(!previous && input.kind === 'context' ? { turnTrigger: 'live_context' } : {}),
      });
      const acknowledgedTurnId = previous ? reply?.turnId : reply?.turn?.id;
      if (typeof acknowledgedTurnId !== 'string' || !acknowledgedTurnId || (previous && acknowledgedTurnId !== previous))
        throw new Error('Live input acceptance identity unavailable');
      accepted = acknowledgedTurnId;
      outcome = 'accepted';
      if (!previous) {
        turnId = accepted;
        children.advanceRootTurn(accepted);
        await live.observe({ method: 'turn/started', params: { threadId, turn: { id: accepted } } });
      }
    } catch (error) {
      if (requestSignal.aborted || signal.aborted) outcome = 'cancelled';
      else if (error instanceof AppServerRejection) outcome = 'rejected';
      throw error;
    } finally {
      await live.settleInput({ requestId: prepared.requestId, outcome, ...(accepted ? { nativeTurnId: accepted } : {}) });
    }
    if (input.kind === 'text')
      void rpc.request('thread/realtime/appendText', {
        threadId,
        role: 'developer',
        text: 'The quoted user text was accepted by the native turn; do not resubmit it. ' +
          JSON.stringify({ sourceMessageId: input.clientUserMessageId, text: prepared.message }),
      }).catch(() => undefined);
    return accepted;
  }

  async function safeBoundary(kind) {
    boundaryOpen = true;
    try {
      await live.atSafeBoundary(kind, Boolean(turnId));
    } finally {
      boundaryOpen = false;
    }
  }

  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    yield { type: 'native_bound', nativeSessionId: threadId };
    if (!(await live.authorizeStart(scope))) {
      yield { type: 'done', outcome: 'cancelled' };
      return;
    }
    signal.throwIfAborted();
    const accepted = await rpc.request('turn/start', initialTurn);
    turnId = accepted?.turn?.id;
    if (typeof turnId !== 'string' || !turnId || accepted.turn.status === 'failed') throw new Error('Live initial native turn unavailable');

    children = createCodexSubexecutionTracker({
      binding: { threadId, turnId },
      emitChildTurnStarts: true,
      readThread: childThreadId => rpc.request('thread/read', { threadId: childThreadId, includeTurns: false }),
    });
    const attached = live.attachAndHold(scope, {
      async request(method, params) {
        if (!closed && params.threadId === threadId) {
          if (realtimeControls.has(method)) return rpc.request(method, params);
          if (method === 'turn/interrupt') {
            if (turnId && params.turnId === turnId) return rpc.request(method, params);
            // Host can request Stop while this exact terminal notification is still reaching it.
            if (!turnId && completedTurnId && params.turnId === completedTurnId) return {};
          }
        }
        throw new Error('Live RPC is outside the attached native thread');
      },
      async submitText(text, sourceMessageId) {
        if (closed || signal.aborted) throw new Error('Live call ended');
        const receipt = Promise.withResolvers();
        pending.add(receipt);
        enqueue({
          kind: 'text',
          input: { kind: 'text', text, sourceRef: sourceMessageId, clientUserMessageId: sourceMessageId },
          receipt,
        });
        return receipt.promise;
      },
      async submitContextAtBoundary(text, sourceRefs, contextKind, requestSignal, authorize, clientUserMessageId) {
        if (closed || !boundaryOpen || !sourceRefs.length) throw new Error('Live provider is outside a safe boundary');
        return send({
          kind: 'context', text, sourceRefs, contextKind, clientUserMessageId,
        }, authorize, requestSignal);
      },
      async wakeBoundary() { enqueue({ kind: 'wake' }); },
    });
    void attached.then(() => enqueue({ kind: 'finished' }), () => enqueue({ kind: 'failed' }));
    enqueue({ kind: 'notice', notice: { method: 'turn/started', params: { threadId, turn: { id: turnId } } } });

    for (;;) {
      while (!mailbox.length) {
        await wake.promise;
        wake = Promise.withResolvers();
      }
      const next = mailbox.shift();
      if (next.kind === 'finished') {
        if (turnId) throw new Error('Live surface finished before the native turn settled');
        yield { type: 'done', outcome: 'completed' };
        return;
      }
      if (next.kind === 'failed' || next.kind === 'abort' || (next.kind === 'notice' && !next.notice))
        throw new Error('Live carrier ended without confirmation');
      if (next.kind === 'text') {
        try {
          next.receipt.resolve(await send(next.input));
        } catch (error) {
          if (!signal.aborted && error instanceof AppServerRejection) next.receipt.resolve({ outcome: 'rejected' });
          else next.receipt.reject(error);
        } finally {
          pending.delete(next.receipt);
        }
        continue;
      }
      if (next.kind === 'wake') {
        await safeBoundary('idle');
        continue;
      }
      const { method, params } = next.notice;
      if (method === 'turn/started' && params?.threadId === threadId && typeof params.turn?.id === 'string') {
        turnId = params.turn.id;
        children.advanceRootTurn(turnId);
      }
      const child = await children.observe(next.notice);
      if (child.event) await live.observeSubexecution?.(projectCodexSubexecution(child.event, invocationId).event);
      if (params?.threadId !== threadId || child.scope !== 'root') continue;
      const completed = method === 'turn/completed' && params.turn?.id === turnId;
      if (completed) {
        completedTurnId = turnId;
        turnId = undefined;
      }
      await live.observe(next.notice);
      if (completed) await safeBoundary('turn_complete');
      else if (method === 'item/completed' && params.turnId === turnId && safeItemTypes.has(params.item?.type) &&
          params.item.status !== 'inProgress' && params.item.status !== 'in_progress')
        await safeBoundary('tool_complete');
    }
  } finally {
    closed = true;
    release();
    signal.removeEventListener('abort', onAbort);
    for (const receipt of pending) receipt.reject(new Error('Live call ended'));
    await rpc.close(true);
  }
}
