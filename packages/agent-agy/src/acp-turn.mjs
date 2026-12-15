import { projectAcpTools } from '../../acp-runtime-utils/src/tool-events.mjs';
import { projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';

// AGY can emit its executor failure as the entire assistant reply and still end normally.
const executorFailure = /^⚠\uFE0F? failed to construct executor: unknown model key [A-Za-z0-9_.-]{1,128}: model not found$/;

export async function* streamAgyAcpTurn(acp, input, nativeId, signal) {
  let hasOutput = false;
  let diagnostic = '';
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
        const modelUnavailable = !cancelled && diagnostic !== undefined && executorFailure.test(diagnostic.trim());
        if (modelUnavailable) {
          yield {
            type: 'error',
            code: 'model_unavailable',
            disposition: 'terminal',
            message: 'Antigravity 无法加载会话模型。请检查模型设置，或归档该成员的旧会话后重新发送。历史已保留。',
          };
        }
        const completed =
          frame.finalResponse && frame.stopReason === 'end_turn' && hasOutput && !modelUnavailable;
        yield {
          type: 'done',
          outcome: cancelled ? 'cancelled' : completed ? 'completed' : 'failed',
          ...(modelUnavailable ? { errorCode: 'model_unavailable' } : {}),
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
          if (diagnostic !== undefined) {
            diagnostic = diagnostic.length + content.text.length <= 512 ? diagnostic + content.text : undefined;
          }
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
