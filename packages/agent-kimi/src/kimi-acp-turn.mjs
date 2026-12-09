import { projectAcpSplitToolUpdates } from '../../acp-runtime-utils/src/tool-events.mjs';
import { projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';
import { formatKimiTurnFailure } from './kimi-native-turn-ledger.ts';

export async function* streamKimiAcpTurn(acp, input, nativeId, signal, { propagateAbortErrors = false } = {}) {
  let seen = false;
  let messageUsage;
  const startedCalls = new Set();
  try {
    const stream = await acp.prompt({ hostSessionId: input.sessionId, prompt: input.prompt }, signal);
    for await (const frame of stream) {
      if (frame.kind === 'terminal') {
        const ledger = frame.terminalLedger;
        const canceled = signal.aborted || frame.stopReason === 'cancelled' || ledger?.reason === 'cancelled';
        const failure = ledger?.reason === 'failed' ? formatKimiTurnFailure({
          name: ledger['error.name'],
          code: ledger['error.code'],
          statusCode: ledger['error.details.statusCode'],
          message: ledger['error.message'],
        }) : undefined;
        const completed = frame.finalResponse && frame.stopReason === 'end_turn' && seen && !failure &&
          !frame.errorCode && !frame.errorMessage;
        const detail = failure
          ? (seen ? '失败前已输出部分内容。' : '') + failure
          : frame.errorMessage || (!seen && frame.stopReason === 'end_turn' ? '上游未提供失败原因' : undefined);
        const errorCode = frame.errorCode ?? (failure || !seen ? (seen ? 'prompt_failure' : 'empty_response') : undefined);
        if (!canceled && detail) yield { type: 'status', detail };
        yield {
          type: 'done',
          outcome: canceled ? 'cancelled' : completed ? 'completed' : 'failed',
          ...(!canceled && !completed && errorCode ? { errorCode } : {}),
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
    if (!signal.aborted || propagateAbortErrors) throw error;
  }
  yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
}
