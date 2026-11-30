export async function* streamKimiAcpTurn(acp, input, nativeId, signal) {
  let seen = false;
  try {
    const stream = await acp.prompt({ hostSessionId: input.sessionId, prompt: input.prompt }, signal);
    for await (const frame of stream) {
      if (frame.kind === 'terminal') {
        const canceled = signal.aborted || frame.stopReason === 'cancelled';
        const completed = frame.finalResponse && frame.stopReason === 'end_turn' && seen;
        yield { type: 'done', outcome: canceled ? 'cancelled' : completed ? 'completed' : 'failed' };
        return;
      }
      if (frame.update.sessionId !== nativeId) throw new Error('Unexpected Kimi ACP session');
      const { sessionUpdate, content } = frame.update.update;
      if (!signal.aborted && sessionUpdate === 'agent_message_chunk' && content?.type === 'text' && content.text) {
        seen = true;
        yield { type: 'output', text: content.text };
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
}
