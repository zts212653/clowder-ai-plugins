import { projectAcpTools } from './acp-tool-events.mjs';

export async function* streamAgyAcpTurn(acp, input, nativeId, signal) {
  let hasOutput = false;
  const tools = new Map();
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
      if (signal.aborted) continue;
      const update = frame.update.update;
      const { sessionUpdate, content } = update;
      yield* projectAcpTools(update, tools);
      if (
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
