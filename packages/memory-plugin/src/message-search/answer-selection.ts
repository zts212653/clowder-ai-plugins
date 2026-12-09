import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { readAnswerDecisionIndex } from './answer-decision-index.js';
import { decisionSourceKey } from './answer-decision-ledger.js';
import {
  type AnswerCoordinate,
  type AnswerRow,
  canonicalAnswerSourceReader,
  type PublishedAnswerSources,
  revalidateAnswerRow,
  withPublishedAnswerSnapshot,
} from './answer-published-source.js';
import { AnswerSelectionError, verifySelectedMessageQuote } from './answer-selected-quote.js';
import { selectedMessageSourcesSchema } from './answer-selection-schema.js';
import { boundSavedSearchAnswer } from './answer-snapshot-envelope.js';
import { answerSourceParts } from './answer-source-parts.js';

type SelectionProofOptions = {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly decisionRepository?: string;
  readonly invocationSource?: AnswerCoordinate;
  requireSource(): Promise<void>;
};

function selectedSnippet(text: string, source: AnswerRow['snippet']['source']) {
  let end = Math.min(text.length, 240);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
  let previous = 0;
  let sentences = 0;
  for (const boundary of text.slice(0, end).matchAll(/[。！？]+|[.!?]+(?=\s|$)/gu)) {
    const boundaryEnd = boundary.index + boundary[0].length;
    if (text.slice(previous, boundary.index).trim() && ++sentences >= 2) {
      end = boundaryEnd;
      break;
    }
    previous = boundaryEnd;
  }
  return { text: text.slice(0, end), start: 0, end, source };
}

/** Do not keep awaiting a source read past its portion of the existing request budget. */
async function beforeCutoff<T>(cutoff: number, parent: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
  parent.throwIfAborted();
  const remaining = cutoff - Date.now();
  if (remaining <= 0) return undefined;
  const child = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => child.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  try {
    const stop = new Promise<undefined>((resolve, reject) => {
      child.signal.addEventListener('abort', () => reject(child.signal.reason), { once: true });
      timer = setTimeout(() => {
        resolve(undefined);
        child.abort(new DOMException('Answer source read timed out', 'TimeoutError'));
      }, remaining);
    });
    const result = await Promise.race([work(child.signal), stop]);
    parent.throwIfAborted();
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    parent.removeEventListener('abort', onAbort);
    child.abort();
  }
}

/** Resolve selected source locations using canonical current data, without repeating a search. */
export async function selectPublishedAnswer(
  db: Database.Database,
  sources: PublishedAnswerSources,
  query: string,
  selections: readonly unknown[],
  catId: string,
  options: SelectionProofOptions,
) {
  if (!query.trim() || query.length > 2000 || !catId) throw new AnswerSelectionError('Invalid answer selection');
  const chosen = selectedMessageSourcesSchema.parse(selections);
  const deadlineAt = Math.min(options.deadlineAt ?? Infinity, Date.now() + 15_000);
  const timeout = AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const { invocationSource } = options;
  const reader = (lifetime: AbortSignal) => {
    const read = canonicalAnswerSourceReader(db, sources.readPublished, lifetime);
    return async (coordinate: AnswerCoordinate) =>
      invocationSource?.threadId === coordinate.threadId && invocationSource.messageId === coordinate.messageId
        ? null
        : read(coordinate);
  };
  const authorize = async () => {
    const complete = await beforeCutoff(deadlineAt - 250, signal, async () => {
      await options.requireSource();
      return true;
    });
    if (!complete) throw new DOMException('Answer source authorization deadline exceeded', 'TimeoutError');
  };
  await authorize();
  const read = async (ref: AnswerCoordinate) => {
    const value = await beforeCutoff(deadlineAt - 750, signal, (lifetime) => reader(lifetime)(ref));
    if (value === undefined) throw new DOMException('Selected source verification deadline exceeded', 'TimeoutError');
    return value;
  };

  const results: AnswerRow[] = [];
  for (const input of chosen) {
    const admitted = await read(input);
    if (!admitted) throw new AnswerSelectionError('Selected source is not accessible or current');
    const selection = await verifySelectedMessageQuote(input, admitted, read);
    const { message, revision, content, threadTitle } = admitted;
    const { attribution, timelineOrderAt } = message.publication;
    const visible = answerSourceParts(message)
      .map((part) => part.text)
      .join('\n\n');
    const { threadId, messageId } = input;
    results.push({
      readRef: { kind: 'message', threadId, messageId, expectedRevision: revision },
      threadId,
      messageId,
      threadTitle,
      ...attribution,
      timestamp: message.timestamp,
      timelineOrderAt,
      snippet: selectedSnippet(
        visible.trim() ? visible : content,
        visible === message.content && visible.trim() ? 'body' : 'attachment-text',
      ),
      highlights: [],
      match: 'selected',
      contentRevision: revision,
      publiclyQuotable: true,
      selection,
    });
  }
  const cutoff = Math.min(deadlineAt - 2000, Date.now() + 750);
  const ledger = await beforeCutoff(cutoff, signal, (lifetime) =>
    readAnswerDecisionIndex(options.decisionRepository, results, { signal: lifetime, deadlineAt: cutoff }),
  );
  for (const row of results) {
    const facts = ledger?.facts.get(decisionSourceKey(row));
    if (facts?.length) row.decisionSources = facts;
  }
  const refs = [
    ...results.flatMap((row) => [row, ...(row.selection?.quotation?.origin ? [row.selection.quotation.origin] : [])]),
    ...(invocationSource ? [invocationSource] : []),
  ];
  const current = await beforeCutoff(deadlineAt - 750, signal, (lifetime) =>
    withPublishedAnswerSnapshot(sources, refs, lifetime, async () => {
      const revalidate = reader(lifetime);
      const rows: AnswerRow[] = [];
      for (const row of results) {
        const live = await revalidateAnswerRow(row, revalidate);
        if (live) rows.push(live);
      }
      await authorize();
      return rows;
    }),
  );
  if (current === undefined) throw new DOMException('Selected source verification deadline exceeded', 'TimeoutError');
  if (!current?.length) throw new AnswerSelectionError('Selected sources changed before preparation');
  return boundSavedSearchAnswer({
    searchId: randomUUID(),
    query,
    results: current,
    meta: {
      scope: 'global',
      sort: 'selected',
      requestedMode: 'selected',
      effectiveMode: 'selected',
      degraded: false,
      partial: current.length !== chosen.length,
      hasMore: current.length !== chosen.length,
      candidateLimit: chosen.length,
      semanticCandidatesLimited: false,
      sourceCoverage: 'unknown',
      freshness: 'unknown',
      resultKind: 'selected-answer',
      answerSelection: { v: 1, catId, requested: chosen.length },
      decisionIndex: {
        status: ledger?.status ?? 'unavailable',
        ...(ledger?.revision ? { revision: ledger.revision } : {}),
      },
      response: { budgetChars: 24_000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
    },
  });
}
