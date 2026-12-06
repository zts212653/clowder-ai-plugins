function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseClaudeQuotaSample(output, observedAt) {
  let model;
  let success = false;
  let latestWindows;
  for (const line of output.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === 'assistant' && typeof event.message?.model === 'string') model = event.message.model;
    if (event.type === 'result') success = event.subtype === 'success' && event.is_error !== true;
    if (event.type === 'rate_limit_event') {
      const raw = event.rate_limit_info?.unifiedWindows;
      if (isRecord(raw) && Object.keys(raw).length) latestWindows = raw;
    }
  }
  if (!success || !model || model.length > 200 || !latestWindows) {
    throw new Error('claude_quota_reading_unavailable');
  }
  const windowsById = Object.fromEntries(
    Object.entries(latestWindows).map(([id, window]) => {
      const used = window?.utilization;
      const resetsAt = window?.resetsAt;
      const status = window?.status;
      return [id, {
        ...(Number.isFinite(used) && used >= 0 && used <= 1 ? { used } : {}),
        ...(Number.isFinite(resetsAt) && resetsAt >= 0 && resetsAt < 8640000000000
          ? { resetsAtEpochSeconds: resetsAt }
          : {}),
        ...(typeof status === 'string' && status.length <= 80 ? { status } : {}),
      }];
    }),
  );
  return { source: 'native-command', observedAt, model, windowsById };
}
