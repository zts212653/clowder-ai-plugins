import { AppServerConnectionClosed, createAppServerRpc } from './app-server-rpc.mjs';
import { verifyControlAccount } from './control-account.mjs';

export function projectControlProcess(context, experimentalApi = false) {
  if (!context.nativeRuntime?.withControlProcess) return context;
  return {
    ...context,
    nativeRuntime: {
      withControlConnection: (signal, use, onNotification) =>
        withControlProcess(context.nativeRuntime, signal, use, onNotification, experimentalApi),
    },
  };
}

function withControlProcess(nativeRuntime, signal, use, onNotification, experimentalApi) {
  return nativeRuntime.withControlProcess(signal, async (control) => {
    const rpc = createAppServerRpc(control.process);
    const interrupted = Promise.withResolvers();
    void interrupted.promise.catch(() => undefined);
    const abort = () => interrupted.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const unsubscribe = rpc.subscribe((event) => {
      if (event) onNotification?.(event);
      else interrupted.reject(new AppServerConnectionClosed());
    });
    const unsubscribeInteractions = rpc.subscribeInteractions(async ({ method, params }) => {
      const ids = method === 'item/tool/requestUserInput' && Array.isArray(params?.questions)
        ? params.questions.map((question) => question?.id)
        : [];
      if (ids.length && ids.every((id) => typeof id === 'string' && id.startsWith('mcp_tool_call_approval_')))
        return { result: { answers: Object.fromEntries(ids.map((id) => [id, { answers: ['__codex_mcp_decline__'] }])) } };
      return { error: { code: -32601, message: 'Server request unsupported by this adapter' } };
    });
    const request = (method, params) => rpc.request(method, params, signal);
    try {
      signal.throwIfAborted();
      const initialized = await request('initialize', {
        clientInfo: { name: 'cat-cafe', title: 'Clowder AI native thread controls', version: '1' },
        capabilities: experimentalApi ? { experimentalApi: true } : {},
      });
      await rpc.notify('initialized');
      await verifyControlAccount(request, control);
      return await Promise.race([use({ initialized, request, publishReview: control.publishReview }), interrupted.promise]);
    } catch (error) {
      if (error instanceof AppServerConnectionClosed) throw new Error('authoritative_native_rpc_stream_closed');
      throw error;
    } finally {
      unsubscribe();
      unsubscribeInteractions();
      signal.removeEventListener('abort', abort);
      await rpc.close(signal.aborted);
    }
  });
}
