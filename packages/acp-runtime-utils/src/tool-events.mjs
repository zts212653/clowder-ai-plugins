export function* projectAcpTools(update, calls) {
  const { sessionUpdate, toolCallId: callId, title, kind, status, rawInput, rawOutput, content } = update;
  if (
    (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') ||
    typeof callId !== 'string' || !callId || callId.length > 512
  ) return;
  const finished = status === 'completed' || status === 'failed';
  if (calls.get(callId) === 'finished') return;
  if (!calls.has(callId) && (sessionUpdate === 'tool_call' || finished)) {
    calls.set(callId, 'started');
    const name = String(title || kind || 'tool').slice(0, 512);
    yield { type: 'tool_call', callId, name, ...(rawInput === undefined ? {} : { input: rawInput }) };
  }
  if (finished) {
    calls.set(callId, 'finished');
    const output = typeof rawOutput === 'string'
      ? rawOutput
      : Array.isArray(content)
        ? content.map((block) => block?.content?.text).filter((text) => typeof text === 'string').join('\n')
        : '';
    yield {
      type: 'tool_result', callId, status: status === 'completed' ? 'ok' : 'error',
      ...(output ? { output: output.slice(0, 8192) } : {}),
    };
  }
}

export function* projectAcpSplitToolUpdates(update, startedCalls) {
  const { sessionUpdate, toolCallId, title, kind, status, rawInput, rawOutput, content } = update;
  if (
    (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') ||
    typeof toolCallId !== 'string' || !toolCallId
  ) return;
  const callId = toolCallId.slice(0, 512);
  if (sessionUpdate === 'tool_call') {
    startedCalls.add(callId);
    const name = String(title || kind || 'tool').slice(0, 512);
    yield { type: 'tool_call', callId, name, ...(rawInput === undefined ? {} : { input: rawInput }) };
  } else if (status === 'completed' || status === 'failed') {
    if (!startedCalls.has(callId)) {
      startedCalls.add(callId);
      const name = String(title || kind || 'tool').slice(0, 512);
      yield { type: 'tool_call', callId, name };
    }
    const output = Array.isArray(content)
      ? content
          .map((entry) => (typeof entry?.content?.text === 'string' ? entry.content.text : typeof entry?.text === 'string' ? entry.text : ''))
          .filter(Boolean)
          .join('\n')
      : typeof rawOutput === 'string'
        ? rawOutput
        : '';
    yield {
      type: 'tool_result', callId, status: status === 'failed' ? 'error' : 'ok',
      ...(output ? { output: output.slice(0, 8192) } : {}),
    };
  }
}
