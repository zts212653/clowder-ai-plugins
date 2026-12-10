import { restoreControlThread } from './control-thread.mjs';

function reviewTarget(target) {
  switch (target.kind) {
    case 'uncommitted_changes':
      return { type: 'uncommittedChanges' };
    case 'base_branch':
      return { type: 'baseBranch', branch: target.branch };
    case 'commit':
      return { type: 'commit', sha: target.sha, ...(target.title ? { title: target.title } : {}) };
    case 'custom':
      return { type: 'custom', instructions: target.instructions };
  }
}

function projectReviewItem(item, completedAt) {
  if (typeof item?.id !== 'string' || !Number.isFinite(completedAt)) return;
  const { id, type, review, text } = item;
  if (type === 'enteredReviewMode' && typeof review === 'string')
    return { id, kind: 'mode_entered', text: review, completedAt };
  if (type === 'exitedReviewMode' && typeof review === 'string')
    return { id, kind: 'mode_exited', text: review, completedAt };
  if (type === 'agentMessage' && typeof text === 'string') return { id, kind: 'message', text, completedAt };
}

export async function nativeReview({ sessionId, request }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.withControlConnection || !sessionId || !request)
    throw new Error('authoritative_native_review_scope_unavailable');

  let onNotification;
  return nativeRuntime.withControlConnection(signal, async (connection) => {
    await restoreControlThread(connection, sessionId);
    const terminal = Promise.withResolvers();
    void terminal.promise.catch(() => undefined);
    const pending = [];
    const items = [];
    let binding;
    let settled = false;
    let updates = Promise.resolve();
    const publish = (update) => {
      updates = updates.then(() => connection.publishReview?.(update));
      void updates.catch(terminal.reject);
    };

    const running = () => ({ status: 'running', ...binding, items: [...items] });
    const settle = (turn, notify = true) => {
      settled = true;
      const summary = items.findLast(({ kind }) => kind === 'mode_exited' || kind === 'message')?.text;
      const status = turn.status === 'completed' ? 'completed' : 'failed';
      const errorCode = turn.status === 'interrupted' ? 'provider_review_interrupted'
        : typeof turn.error?.message === 'string' ? 'provider_review_failed' : 'unknown_failure';
      const snapshot = {
        status,
        ...binding,
        items: [...items],
        result: { status, ...(summary ? { summary } : {}), ...(status === 'failed' ? { errorCode } : {}) },
      };
      if (notify) publish(snapshot);
      void updates.then(() => terminal.resolve(snapshot), terminal.reject);
    };

    onNotification = ({ method, params }) => {
      if (settled || signal.aborted || typeof params?.threadId !== 'string') return;
      const turn = method === 'turn/completed' ? params.turn : undefined;
      const turnId = method === 'turn/completed' ? turn?.id : params.turnId;
      if (typeof turnId !== 'string') return;
      const item = method === 'item/completed' ? projectReviewItem(params.item, params.completedAtMs) : undefined;
      if (!turn && !item) return;
      if (!binding) pending.push({ threadId: params.threadId, turnId, turn, item });
      else if (params.threadId === binding.reviewThreadId && turnId === binding.turnId) {
        if (item) {
          items.push(item);
          publish(running());
        } else settle(turn);
      }
    };

    const response = await connection.request('review/start', {
      threadId: sessionId,
      target: reviewTarget(request.target),
      delivery: request.delivery,
    });
    const { turn, reviewThreadId } = response ?? {};
    const turnId = turn?.id;
    if (typeof reviewThreadId !== 'string' || !reviewThreadId || typeof turnId !== 'string' || !turnId ||
        (request.delivery === 'inline' && reviewThreadId !== sessionId))
      throw new Error('authoritative_native_review_response_invalid');
    binding = { runtimeSessionId: sessionId, reviewThreadId, turnId };
    let earlyTerminal;
    for (const event of pending) {
      if (event.threadId !== reviewThreadId || event.turnId !== turnId) continue;
      if (event.turn) {
        earlyTerminal = event.turn;
        break;
      }
      items.push(event.item);
    }
    pending.length = 0;
    const now = Date.now();
    if (Array.isArray(turn.items)) items.push(...turn.items.flatMap((item) => projectReviewItem(item, now) ?? []));
    publish(running());
    if (['completed', 'failed', 'interrupted'].includes(turn.status)) settle(turn, false);
    else if (earlyTerminal) settle(earlyTerminal);
    return terminal.promise;
  }, (event) => onNotification?.(event));
}
