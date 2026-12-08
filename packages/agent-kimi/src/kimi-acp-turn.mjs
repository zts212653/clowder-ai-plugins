import { projectAcpSplitToolUpdates } from '../../acp-runtime-utils/src/tool-events.mjs';
import { projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';

export async function* streamKimiAcpTurn(acp, input, nativeId, signal) {
  let seen = false;
  let messageUsage;
  const startedCalls = new Set();
  try {
    const stream = await acp.prompt({ hostSessionId: input.sessionId, prompt: input.prompt }, signal);
    for await (const frame of stream) {
      if (frame.kind === 'terminal') {
        const canceled = signal.aborted || frame.stopReason === 'cancelled';
        const completed = frame.finalResponse && frame.stopReason === 'end_turn' && seen && !frame.errorCode && !frame.errorMessage;
        if (!canceled && frame.errorMessage) yield { type: 'status', detail: frame.errorMessage };
        yield {
          type: 'done',
          outcome: canceled ? 'cancelled' : completed ? 'completed' : 'failed',
          ...(!canceled && frame.errorCode ? { errorCode: frame.errorCode } : {}),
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
      } else if (update?.sessionUpdate === 'usage_update') {
        const usage = projectAcpContextUsage(update);
        if (usage.contextUsedTokens !== undefined && usage.contextWindowSize !== undefined) messageUsage = usage;
      } else if (update) {
        yield* projectAcpSplitToolUpdates(update, startedCalls);
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
}
