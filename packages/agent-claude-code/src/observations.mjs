export function claudeInputTokens(raw) {
  const counts = [raw?.input_tokens, raw?.cache_read_input_tokens, raw?.cache_creation_input_tokens]
    .filter((value) => Number.isSafeInteger(value) && value >= 0);
  const total = counts.reduce((sum, value) => sum + value, 0);
  return counts.length && Number.isSafeInteger(total) ? total : undefined;
}

export function claudeUsage(terminal, lastTurnInputTokens, model) {
  const raw = terminal?.usage;
  const models = terminal?.modelUsage ?? terminal?.model_usage ?? {};
  const windows = Object.values(models);
  const modelUsage = models[model] ?? (windows.length === 1 ? windows[0] : undefined);
  const window = modelUsage?.contextWindow ?? modelUsage?.context_window;
  const costUsd = terminal?.total_cost_usd;
  const counts = Object.fromEntries([
    ['inputTokens', claudeInputTokens(raw)],
    ['outputTokens', raw?.output_tokens],
    ['cacheReadTokens', raw?.cache_read_input_tokens],
    ['cacheCreationTokens', raw?.cache_creation_input_tokens],
    ['cacheCreation5mTokens', raw?.cache_creation?.ephemeral_5m_input_tokens],
    ['cacheCreation1hTokens', raw?.cache_creation?.ephemeral_1h_input_tokens],
    ['lastTurnInputTokens', lastTurnInputTokens],
    ['contextUsedTokens', lastTurnInputTokens],
    ['contextWindowSize', window > 0 ? window : undefined],
    ['numTurns', terminal?.num_turns],
  ].filter(([, value]) => Number.isSafeInteger(value) && value >= 0));
  if (Number.isFinite(terminal?.duration_ms) && terminal.duration_ms >= 0) counts.durationMs = terminal.duration_ms;
  if (Number.isFinite(terminal?.duration_api_ms) && terminal.duration_api_ms >= 0) counts.durationApiMs = terminal.duration_api_ms;
  if (Number.isFinite(costUsd) && costUsd >= 0) Object.assign(counts, { costUsd, costEstimated: false });
  return Object.keys(counts).length ? counts : undefined;
}

const mcpStatuses = new Set(['connected', 'pending', 'failed', 'disabled', 'needs-auth']);

export function claudeMcpStatus(event) {
  const raw = event.mcp_servers;
  const entries = Array.isArray(raw) ? raw : raw && typeof raw === 'object'
    ? Object.entries(raw).map(([name, value]) => ({ name, status: typeof value === 'string' ? value : value?.status }))
    : [];
  const servers = entries.slice(0, 128).flatMap((server) => {
    const { name, status } = server ?? {};
    return typeof name === 'string' && name.length <= 512 && name === name.trim() && name && mcpStatuses.has(status)
      ? [{ name, status }]
      : [];
  });
  if (servers.length) return { type: 'mcp_status', servers };
}

export function claudeCompaction(event, runtimeSessionId) {
  if (event.type !== 'system' || event.subtype !== 'compact_boundary' || event.session_id !== runtimeSessionId ||
      typeof event.uuid !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(event.uuid)) return;
  return {
    type: 'compaction_observed',
    observation: { eventId: event.uuid, runtimeSessionId, evidenceRef: `claude-compact-boundary:${event.uuid}` },
  };
}
