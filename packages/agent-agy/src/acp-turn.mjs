export async function* streamAgyAcpTurn(acp, input, nativeId, signal) {
  let hasOutput = false;
  try {
    const stream = await acp.prompt(
      { hostSessionId: input.sessionId, prompt: input.prompt },
      signal,
    );
    for await (const frame of stream) {
      if (frame.kind === 'terminal') {
        const cancelled = signal.aborted || frame.stopReason === 'cancelled';
        const completed =
          frame.finalResponse && frame.stopReason === 'end_turn' && hasOutput;
        yield {
          type: 'done',
          outcome: cancelled ? 'cancelled' : completed ? 'completed' : 'failed',
        };
        return;
      }
      if (frame.update.sessionId !== nativeId)
        throw new Error('Unexpected Antigravity ACP update');
      const { sessionUpdate, content } = frame.update.update;
      if (
        !signal.aborted &&
        sessionUpdate === 'agent_message_chunk' &&
        content?.type === 'text' &&
        content.text
      ) {
        hasOutput = true;
        yield { type: 'output', text: content.text };
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
}
