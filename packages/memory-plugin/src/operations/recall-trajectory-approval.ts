import type { PluginMessagingHost, PluginThreadMessage } from '@clowder-ai/plugin-sdk';

/**
 * Non-approval context guard — first-pass gate before keyword matching.
 * Returns true when the message is NOT a clear imperative approval:
 * (a) question mark anywhere — "LGTM? not sure", "approved? let me check"
 * (b) ends with question/hedging particle — "可以合入吧", "放行嘛"
 * (c) conditional prefix — "如果没问题再合入", "要是没问题就合入"
 */
function isNonApprovalContext(text: string): boolean {
  if (/[？?]/.test(text)) return true;
  if (/[吗么吧嘛]\s*$/.test(text)) return true;
  if (/^(如果|要是|假如)/.test(text)) return true;
  return false;
}

// operator acceptance: full-text patterns (anchored or word-bounded — safe in long sentences).
const CVO_ACCEPT_PATTERNS = [
  /^\s*(please\s+)?merge(\s+(it|this|the\s+pr|please))?\s*[!.]*$/i,
  /^好[的了]?\s*[，,。.！!]?\s*$/,
  /^可以[了]?\s*$/,
];

// operator acceptance: clause-anchored Chinese patterns.
// Split by clause separators and match only standalone short clauses.
// "看了，没问题" → clause "没问题" matches; "没问题的话再合入" → no clause match.
const CVO_ACCEPT_CLAUSE = [
  /^没问题[的了]?\s*$/,
  /^可以合入[了]?\s*$/,
  /^走起[!！]?\s*$/,
  /^通过[了]?\s*$/,
  /^lgtm[.!]*\s*$/i,
  /^approved?[.!]*\s*$/i,
];

// Negation compound phrases — checked BEFORE positive patterns.
const CVO_NEGATION_PATTERNS = [
  /不通过/,
  /不可以/,
  /别合入/,
  /没通过/,
  /未通过/,
  /\bdo\s+not\s+merge\b/i,
  /\bnot\s+merge\b/i,
  /\bdon'?t\s+merge\b/i,
  /\bnot[\s-]+approved?\b/i,
  /\bnot[\s-]+lgtm\b/i,
];

// Reviewer approval: clause-anchored patterns (Chinese + English).
const REVIEWER_APPROVE_CLAUSE = [
  /^没问题[的了]?\s*$/,
  /^可以合入[了]?\s*$/,
  /^放行[了]?\s*$/,
  /^通过[了]?\s*$/,
  /^lgtm[.!]*\s*$/i,
  /^approved?[.!]*\s*$/i,
];

const REVIEWER_NEGATION_PATTERNS = [
  /不通过/,
  /不放行/,
  /不可以/,
  /没通过/,
  /未通过/,
  /\bnot[\s-]+approved?\b/i,
  /\bnot[\s-]+lgtm\b/i,
];

// Reviewer: tagged round-label patterns (whole-message anchored, no clause split needed).
const REVIEWER_TAGGED_PATTERNS = [/^round\s+\d+\s*:\s*(approved?|lgtm)[.!]*\s*$/i];

/** Split text into clauses and check if any standalone clause matches a pattern. */
function matchesClause(text: string, patterns: RegExp[]): boolean {
  return text.split(/[，,。！!；;、\n]+/).some((seg) => {
    const cl = seg.trim();
    return cl.length > 0 && patterns.some((p) => p.test(cl));
  });
}

/** The page is oldest to newest. Each author role keeps its latest definite decision. */
export async function readRecallDecisionFacts(
  messages: readonly PluginThreadMessage[],
  messaging: Pick<PluginMessagingHost, 'get'>,
  owner: string,
  threadId: string,
  assertCurrent: () => Promise<void>,
) {
  let cvoAccepted: boolean | undefined;
  let reviewerApproved: boolean | undefined;
  for (let end = messages.length; end > 0 && (cvoAccepted === undefined || reviewerApproved === undefined); end -= 8) {
    const recent = messages.slice(Math.max(0, end - 8), end).reverse();
    const records = await Promise.all(recent.map(({ id }) => messaging.get(id)));
    await assertCurrent();
    for (const message of records) {
      if (!message || message.threadId !== threadId || message.userId !== owner) continue;
      const text = message.content.trim();
      if (!text) continue;
      const operator = message.from
        ? message.from.kind === 'user' && message.from.userId === owner
        : !message.catId && !message.source;
      const reviewer = message.from ? message.from.kind === 'agent' : Boolean(message.catId && !message.source);
      if (operator && cvoAccepted === undefined) {
        if (CVO_NEGATION_PATTERNS.some((pattern) => pattern.test(text))) cvoAccepted = false;
        else if (
          !isNonApprovalContext(text) &&
          (CVO_ACCEPT_PATTERNS.some((pattern) => pattern.test(text)) || matchesClause(text, CVO_ACCEPT_CLAUSE))
        ) {
          cvoAccepted = true;
        }
      }
      if (reviewer && reviewerApproved === undefined) {
        if (REVIEWER_NEGATION_PATTERNS.some((pattern) => pattern.test(text))) reviewerApproved = false;
        else if (
          !isNonApprovalContext(text) &&
          (REVIEWER_TAGGED_PATTERNS.some((pattern) => pattern.test(text)) ||
            matchesClause(text, REVIEWER_APPROVE_CLAUSE))
        ) {
          reviewerApproved = true;
        }
      }
    }
  }
  return { cvoAccepted: cvoAccepted ?? false, reviewerApproved: reviewerApproved ?? false };
}
