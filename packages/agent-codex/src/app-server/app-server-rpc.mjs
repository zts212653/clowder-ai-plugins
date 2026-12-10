import { codexServedModelPrefix } from '../native-served-model.mjs';

const REQUEST_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 2_000;

export class AppServerConnectionClosed extends Error {
  constructor() {
    super('Codex App Server connection closed');
  }
}

export class AppServerRejection extends Error {
  constructor(error) {
    super('Codex App Server rejected the request');
    if (error?.code === -32600 && typeof error.message === 'string') {
      const message = error.message.trim();
      this.missingRolloutId = /^no rollout found for thread id ([a-f0-9-]+)$/iu.exec(message)?.[1];
      this.activeWriterId = /^thread ([^\s\x00-\x1f]+) already has an active writer$/u.exec(message)?.[1];
    }
  }
}

export function isMissingSavedThread(error, expected) {
  return error instanceof AppServerRejection && error.missingRolloutId !== undefined && error.missingRolloutId === expected;
}

export function isActiveWriterRejection(error, expected) {
  return typeof expected === 'string' && error instanceof AppServerRejection && error.activeWriterId === expected;
}

export function createAppServerRpc(process) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const pending = new Map();
  const exit = Array.fromAsync(process.exit);
  void exit.catch(() => undefined);
  let nextId = 1;
  let onEvent;
  let onServerRequest;
  let onInteraction;
  let onWatcherTool, onTurnAcknowledged, onServedModel;
  let closed;
  let closing;

  const write = (message) => process.write(encoder.encode(JSON.stringify(message) + '\n'));
  const finish = (cause = new Error('Codex App Server transport failed')) => {
    if (closed) return;
    closed = cause;
    for (const { reject } of pending.values()) reject(closed);
    onEvent?.(null, cause instanceof AppServerConnectionClosed && !closing);
  };
  const dispatch = async (line) => {
    if (!line.trim()) return;
    if (line.startsWith(codexServedModelPrefix)) {
      if (!onServedModel || line.length > 4096) return;
      try {
        const observation = JSON.parse(line.slice(codexServedModelPrefix.length));
        if (observation?.provider === 'codex' && observation.carrier === 'app_server') onServedModel(observation);
      } catch {
        // Invalid observation is not a provider response.
      }
      return;
    }
    const message = JSON.parse(line);
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string') {
      if (typeof message.id === 'number' || typeof message.id === 'string') {
        onServerRequest?.();
        const decision = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(message.method)
          ? 'decline' : ['execCommandApproval', 'applyPatchApproval'].includes(message.method) ? 'denied' : undefined;
        if (decision) await write({ id: message.id, result: { decision } });
        else if (['item/tool/requestUserInput', 'mcpServer/elicitation/request'].includes(message.method) && onInteraction) {
          // A native turn acknowledgment may immediately follow the request on this pipe.
          void onInteraction(message).then(response => {
            if (response && !closed) return write({ id: message.id, ...response });
          }).catch(() => finish());
        } else if (message.method === 'item/tool/call' && onWatcherTool) {
          // A tool request can precede its turn/start reply on the same pipe.
          void onWatcherTool(message.params).then(result => {
            if (!closed) return write({ id: message.id, result });
          }).catch(() => finish());
        } else await write({ id: message.id, error: { code: -32601, message: 'Server request unsupported by this adapter' } });
      } else {
        onEvent?.(message);
      }
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    if (Object.hasOwn(message, 'error')) waiter.reject(new AppServerRejection(message.error));
    else if (Object.hasOwn(message, 'result')) {
      if (waiter.threadId) onTurnAcknowledged?.(waiter.threadId, message.result?.turn);
      waiter.resolve(message.result);
    }
  };

  void (async () => {
    let partial = '';
    for await (const chunk of process.stdout) {
      partial += decoder.decode(chunk, { stream: true });
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const line of lines) await dispatch(line);
    }
    await dispatch(partial + decoder.decode());
  })().then(() => finish(new AppServerConnectionClosed()), () => finish());
  void (async () => {
    for await (const _chunk of process.stderr) {
      // Drain the pipe without forwarding provider diagnostics.
    }
  })().catch(() => undefined);

  return {
    notify(method) {
      return write({ method });
    },
    async request(method, params, signal) {
      signal?.throwIfAborted();
      if (closed) throw closed;
      const id = nextId++;
      const response = Promise.withResolvers();
      pending.set(id, { ...response, ...(method === 'turn/start' && { threadId: params.threadId }) });
      const onAbort = () => response.reject(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex App Server request timed out')), REQUEST_TIMEOUT_MS);
        timer.unref?.();
      });
      try {
        const exchange = Promise.all([write({ id, method, params }), response.promise]);
        return (await Promise.race([exchange, timeout]))[1];
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        pending.delete(id);
      }
    },
    subscribe(listener, serverRequest, accepted, servedModel) {
      onEvent = listener;
      onServerRequest = serverRequest;
      onTurnAcknowledged = accepted;
      onServedModel = servedModel;
      if (closed) listener(null);
      return () => {
        if (onEvent === listener) {
          onEvent = undefined;
          onServerRequest = onTurnAcknowledged = onServedModel = undefined;
        }
      };
    },
    subscribeWatcherTools(listener) {
      onWatcherTool = listener;
      return () => { if (onWatcherTool === listener) onWatcherTool = undefined; };
    },
    subscribeInteractions(listener) {
      onInteraction = listener;
      return () => {
        if (onInteraction === listener) onInteraction = undefined;
      };
    },
    close(force = false) {
      closing ??= (async () => {
        let timer;
        try {
          const grace = new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), EXIT_GRACE_MS);
            timer.unref?.();
          });
          if (!force) {
            const orderly = process.endInput().then(() => exit).then(() => true, () => false);
            if (await Promise.race([orderly, grace])) return;
          }
          await process.terminate();
          await exit;
        } finally {
          clearTimeout(timer);
          finish();
        }
      })();
      return closing;
    },
  };
}

