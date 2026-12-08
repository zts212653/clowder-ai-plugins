export async function* streamKimiAcpTurn(acp, input, nativeId, signal) {
  let seen = false;
  let messageUsage;
  const startedCalls = new Set();
  try {
    const stream = await acp.prompt({ hostSessionId: input.sessionId, prompt: input.prompt }, signal);
    for await (const frame of stream) {
      if (frame.kind === 'terminal') {
        const canceled = signal.aborted || frame.stopReason === 'cancelled';
        const completed = frame.finalResponse && frame.stopReason === 'end_turn' && seen;
        yield {
          type: 'done',
          outcome: canceled ? 'cancelled' : completed ? 'completed' : 'failed',
          ...(!canceled && messageUsage ? { messageUsage } : {}),
        };
        return;
      }
      if (frame.update.sessionId !== nativeId) throw new Error('Unexpected Kimi ACP session');
      const update = frame.update.update;
      if (signal.aborted) continue;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
        seen = true;
        yield { type: 'output', text: update.content.text };
      } else if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' && update.content.text) {
        yield { type: 'thinking', text: update.content.text.slice(0, 65536) };
      } else if (
        update?.sessionUpdate === 'usage_update' &&
        Number.isSafeInteger(update.used) && update.used >= 0 &&
        Number.isSafeInteger(update.size) && update.size > 0
      ) {
        messageUsage = { contextUsedTokens: update.used, contextWindowSize: update.size };
      } else if (update?.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string' && update.toolCallId) {
        const callId = update.toolCallId.slice(0, 512);
        const name = String(update.title || update.kind || 'tool').slice(0, 512);
        startedCalls.add(callId);
        yield {
          type: 'tool_call',
          callId,
          name,
          ...(update.rawInput === undefined ? {} : { input: update.rawInput }),
        };
      } else if (
        update?.sessionUpdate === 'tool_call_update' &&
        typeof update.toolCallId === 'string' &&
        update.toolCallId &&
        (update.status === 'completed' || update.status === 'failed')
      ) {
        const callId = update.toolCallId.slice(0, 512);
        if (!startedCalls.has(callId)) {
          startedCalls.add(callId);
          yield {
            type: 'tool_call',
            callId,
            name: String(update.title || update.kind || 'tool').slice(0, 512),
          };
        }
        const textOut = Array.isArray(update.content)
          ? update.content
              .map((entry) => (typeof entry?.content?.text === 'string' ? entry.content.text : typeof entry?.text === 'string' ? entry.text : ''))
              .filter(Boolean)
              .join('\n')
          : typeof update.rawOutput === 'string'
            ? update.rawOutput
            : '';
        yield {
          type: 'tool_result',
          callId,
          status: update.status === 'failed' ? 'error' : 'ok',
          ...(textOut ? { output: textOut.slice(0, 8192) } : {}),
        };
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
}
