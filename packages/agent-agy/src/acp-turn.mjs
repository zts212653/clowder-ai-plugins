import { projectAcpTools } from '../../acp-runtime-utils/src/tool-events.mjs';
import { projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';

export async function* streamAgyAcpTurn(acp, input, nativeId, signal) {
  let hasOutput = false;
  let messageUsage;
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
          ...(!cancelled && messageUsage ? { messageUsage } : {}),
        };
        return;
      }
      if (frame.update.sessionId !== nativeId)
        throw new Error('Unexpected Antigravity ACP update');
      if (signal.aborted) continue;
      const update = frame.update.update;
      const { sessionUpdate, content } = update;
      if (sessionUpdate === 'usage_update') {
        const usage = projectAcpContextUsage(update);
        if (usage.contextUsedTokens !== undefined && usage.contextWindowSize !== undefined) messageUsage = usage;
      }
      yield* projectAcpTools(update, tools);
      if (content?.type === 'text' && content.text) {
        if (sessionUpdate === 'agent_message_chunk') {
          hasOutput = true;
          yield { type: 'output', text: content.text };
        } else if (sessionUpdate === 'agent_thought_chunk') {
          yield { type: 'thinking', text: content.text.slice(0, 65536) };
        }
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
}
