import { readonlyFeatures } from '../readonly-features.mjs';
import { boundedWatcherAccount } from './launch-recipe.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export async function prepareWatcherPlan(port) {
  const plan = await port.prepare(boundedWatcherAccount());
  const config = plan?.config;
  if (typeof plan?.instructions !== 'string' || !object(plan.outputSchema) ||
      !Array.isArray(plan.tools) || plan.tools.some(tool =>
        typeof tool?.name !== 'string' || !tool.name || !object(tool.inputSchema)) ||
      !object(config?.mcp_servers) || Object.values(config.mcp_servers).some(server => server?.enabled !== false))
    throw new Error('Invalid bounded or panel watcher plan');
  if (plan.mode === 'panel') {
    return { ...plan, config: { model_provider: 'openai', mcp_servers: config.mcp_servers } };
  }
  const provider = config.model_providers?.[config.model_provider];
  const endpoint = typeof provider?.base_url === 'string' ? URL.parse(provider.base_url) : null;
  if (plan.mode !== undefined || !endpoint || endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' ||
      !endpoint.port || endpoint.username || endpoint.password ||
      (config.model_context_window !== undefined && config.model_context_window !== 30000) ||
      provider.supports_websockets !== false)
    throw new Error('Invalid bounded watcher plan');
  return {
    ...plan,
    config: {
      ...config,
      model_context_window: 30000,
      agents: { enabled: false },
      features: {
        ...config.features,
        ...Object.fromEntries(
          [...readonlyFeatures, 'hooks', 'multi_agent', 'default_mode_request_user_input',
            'enable_request_compression'].map((feature) => [feature, false]),
        ),
        code_mode_host: true,
        multi_agent_v2: { enabled: false, disable_native_tools: true },
      },
      tools: { experimental_request_user_input: { enabled: false } },
      include_permissions_instructions: false,
      include_environment_context: false,
      include_environment_context_time: false,
      include_collaboration_mode_instructions: false,
      skills: { include_instructions: false },
      orchestrator: { skills: { enabled: false }, mcp: { enabled: false } },
      'apps._default.enabled': false,
    },
  };
}

// The Host can inspect only this native thread and prune only its verified last turn.
export async function watcherHistoryCall(session, signal, invoke) {
  let active = true;
  const current = () => {
    signal.throwIfAborted();
    if (!active) throw new Error('Watcher history callback has ended');
  };
  const read = async () => {
    current();
    const result = await session.rpc.request('thread/read', { threadId: session.nativeId, includeTurns: true });
    current();
    if (result?.thread?.id !== session.nativeId || !Array.isArray(result.thread.turns))
      throw new Error('Watcher native history unavailable');
    return result;
  };
  try {
    return await invoke({
      read,
      async revert(beforeTurnId) {
        const { thread } = await read();
        if (typeof beforeTurnId !== 'string' || !beforeTurnId || thread.turns.at(-1)?.id !== beforeTurnId)
          throw new Error('Watcher native tail changed');
        current();
        return session.rpc.request('thread/revert', { threadId: session.nativeId, beforeTurnId });
      },
    });
  } finally {
    active = false;
  }
}

export function watcherToolHandler(session, turn, port, acknowledged, signal, onResult) {
  const refused = { success: false, contentItems: [{ type: 'inputText', text: 'Watcher tool unavailable. Finish the checkpoint using the available observations.' }] };
  return async params => {
    if (params?.threadId !== session.nativeId || typeof params.turnId !== 'string' ||
        typeof params.callId !== 'string' || !params.callId ||
        !session.watcher.tools.some(tool => tool.name === params.tool)) return refused;
    await acknowledged;
    if (params.turnId !== turn.id || turn.ended || turn.cancelRequested || signal.aborted) return refused;
    try {
      const request = { threadId: session.nativeId, turnId: turn.id, callId: params.callId,
        tool: params.tool, arguments: params.arguments };
      const result = await port.callTool(request);
      onResult?.(request, result);
      return result;
    } catch {
      return refused;
    }
  };
}

// Native totals span cold resumes. The first request reveals this turn's preexisting total.
export function appServerTurnUsage(strictTotals) {
  let baseline, value, lastInputTokens, contextWindowSize;
  return {
    get value() { return value; },
    get messageUsage() {
      if (!value) return undefined;
      const { input_tokens, output_tokens, cached_input_tokens } = value;
      return {
        ...(input_tokens === undefined ? {} : { inputTokens: input_tokens }),
        ...(output_tokens === undefined ? {} : { outputTokens: output_tokens }),
        ...(cached_input_tokens === undefined ? {} : { cacheReadTokens: cached_input_tokens }),
        ...(lastInputTokens === undefined ? {} : { lastTurnInputTokens: lastInputTokens, contextUsedTokens: lastInputTokens }),
        ...(contextWindowSize === undefined ? {} : { contextWindowSize }),
      };
    },
    observe(usage) {
      if (!object(usage?.last) || !object(usage?.total)) return;
      const first = baseline === undefined;
      baseline ??= {};
      const current = strictTotals ? {} : { ...value };
      for (const [native, field] of [['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'], ['cachedInputTokens', 'cached_input_tokens']]) {
        const last = usage.last[native], total = usage.total[native];
        if (!Number.isSafeInteger(last) || !Number.isSafeInteger(total) || last < 0 || total < last) continue;
        if (first) baseline[field] = total - last;
        if (baseline[field] === undefined) continue;
        if (total < baseline[field]) {
          if (strictTotals) throw new Error('Watcher usage total regressed');
          continue;
        }
        const measured = total - baseline[field];
        if (strictTotals || measured >= (current[field] ?? 0)) {
          current[field] = measured;
          if (native === 'inputTokens') lastInputTokens = last;
        }
      }
      if (Number.isSafeInteger(usage.modelContextWindow) && usage.modelContextWindow > 0)
        contextWindowSize = usage.modelContextWindow;
      if (strictTotals || Object.keys(current).length) value = current;
    },
  };
}

