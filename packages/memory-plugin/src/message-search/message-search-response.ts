import type { MessageSearchResponse } from '@clowder-ai/plugin-memory-contract/search';

const MESSAGE_SEARCH_RESPONSE_BUDGET = 24_000;

/** Bound whole canonical rows so neither consumer silently invents a shorter source title/body. */
function boundMessageSearchResponse(
  response: MessageSearchResponse,
  budgetChars = MESSAGE_SEARCH_RESPONSE_BUDGET,
): MessageSearchResponse {
  if (!Number.isInteger(budgetChars) || budgetChars < 2000 || budgetChars > MESSAGE_SEARCH_RESPONSE_BUDGET)
    throw new Error('Invalid message response budget');
  const out = {
    notice: sourceNotice(response.results.length, response.meta),
    ...response,
    results: [...response.results],
    meta: {
      ...response.meta,
      response: {
        budgetChars,
        serializedChars: 0,
        truncated: response.meta.response.truncated,
        continuation: 'unavailable' as const,
      },
    },
  };
  for (;;) {
    // Recompute after whole-row truncation: omitted rows are not readable next steps.
    out.notice = sourceNotice(out.results.length, out.meta);
    let length = JSON.stringify(out).length;
    while (out.meta.response.serializedChars !== length) {
      out.meta.response.serializedChars = length;
      length = JSON.stringify(out).length;
    }
    if (length <= budgetChars) return out;
    if (out.results.length === 0) throw new Error('Message search response metadata exceeds its budget');
    out.results.pop();
    out.meta.hasMore = true;
    out.meta.response.truncated = true;
  }
}

/** Optional decision facts never evict a canonical hit that fits without them. */
export function boundSearchResponse(response: MessageSearchResponse): MessageSearchResponse {
  const plain = response.results.map((row) => {
    const copy = { ...row };
    delete copy.decisionSources;
    return copy;
  });
  const plainMeta = { ...response.meta };
  delete plainMeta.decisionIndex;
  const base = boundMessageSearchResponse({ ...response, results: plain, meta: plainMeta });
  const labelled = boundMessageSearchResponse(response);
  if (labelled.results.length === base.results.length) return labelled;
  const unavailable = { ...base, meta: { ...base.meta, decisionIndex: { status: 'unavailable' as const } } };
  // Even the advisory status must fit without evicting an original hit. Leave
  // a few characters for the existing serialized-size fixed point's digits.
  return JSON.stringify(unavailable).length + 8 <= MESSAGE_SEARCH_RESPONSE_BUDGET
    ? boundMessageSearchResponse(unavailable)
    : base;
}

export function sourceNotice(
  shown: number,
  meta: Pick<MessageSearchResponse['meta'], 'timeWindow' | 'degradeReason' | 'response' | 'hasMore'> & { sort: string },
): NonNullable<MessageSearchResponse['notice']> {
  const window = meta.timeWindow;
  let coverage = '索引覆盖范围尚未确认。最近消息可能尚未入索引，延迟暂无法确认。';
  if (meta.degradeReason === 'passage_vector_budget_exhausted')
    coverage += '语义检索未在时限内完成，本次只列字面匹配的原文。';
  if (meta.degradeReason === 'passage_vector_admission_budget_insufficient')
    coverage += '剩余时间不足，未启动语义检索，本次只列字面匹配的原文。';
  if (meta.sort === 'time' && window) {
    coverage += window.complete
      ? `按相关度取得前 ${window.limit} 条可读来源，再按时间排列；窗口外可能有更早的原文。`
      : `本次核完 ${window.admitted} 条来源，未读满 ${window.limit} 条相关窗口，仅按已核部分的时间排列。`;
  } else coverage += '按相关度列出本次可得的部分来源。';
  if (meta.response.truncated) coverage += '返回受预算限制，当前没有后续分页入口。';
  else if (meta.hasMore && meta.sort === 'time') coverage += '仅列出本次可得的部分来源。';
  return {
    summary: shown
      ? `找到 ${shown} 处可打开的原文，请结合内容和上下文判断。`
      : '本次没有可显示的原文，不能据此判断历史没有相关消息。',
    coverage,
    nextStep: shown ? '打开原文核对内容、原说话者和上下文。' : '可结合已有线索调整查询或查找范围。',
  };
}
