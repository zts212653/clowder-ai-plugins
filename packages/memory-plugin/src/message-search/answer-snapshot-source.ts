import type Database from 'better-sqlite3';
import { readAnswerDecisionIndex } from './answer-decision-index.js';
import {
  type AnswerCoordinate,
  type AnswerRow,
  canonicalAnswerSourceReader,
  type PublishedAnswerSources,
  revalidateAnswerRow,
  withPublishedAnswerSnapshot,
} from './answer-published-source.js';
import { boundSavedSearchAnswer } from './answer-snapshot-envelope.js';
import type { SavedSearchAnswer } from './answer-snapshot-schema.js';

export type { PublishedAnswerSources } from './answer-published-source.js';

type DecisionFact = NonNullable<AnswerRow['decisionSources']>[number];

function sameDecision(left: DecisionFact, right: DecisionFact) {
  return (
    left.status === right.status &&
    left.conclusion === right.conclusion &&
    left.featureId === right.featureId &&
    left.documentPath === right.documentPath &&
    left.decidedBy === right.decidedBy &&
    left.decidedAt === right.decidedAt &&
    Boolean(left.historical) === Boolean(right.historical)
  );
}

/** Revalidate an already bound immutable card using current published sources and the private index. */
export async function projectSavedSearchAnswer(
  db: Database.Database,
  answer: SavedSearchAnswer,
  binding: { readonly messageId: string; readonly blockId: string } | undefined,
  cardReferences: readonly AnswerCoordinate[],
  sources: PublishedAnswerSources,
  signal: AbortSignal,
  deadlineAt: number,
  decisionRepository: string | undefined,
  validateBinding: () => Promise<boolean>,
  excludedSource?: AnswerCoordinate,
) {
  const read = canonicalAnswerSourceReader(db, sources.readPublished, signal);
  const current = async (reference: AnswerCoordinate) =>
    excludedSource?.threadId === reference.threadId && excludedSource.messageId === reference.messageId
      ? null
      : read(reference);
  async function verify() {
    const project = (row: AnswerRow) => revalidateAnswerRow(row, current);

    if (!(await validateBinding())) return null;
    const admitted = [];
    let changedSources = 0;
    let decisionUpdated = false;
    for (const row of answer.results) {
      const fresh = await project(row);
      if (fresh) admitted.push(fresh);
      else changedSources++;
    }
    // Only existing facts can be retained. Refresh their exact declaration; no second search.
    const ledger = admitted.some((row) => row.decisionSources?.length)
      ? await readAnswerDecisionIndex(decisionRepository, admitted, {
          signal,
          deadlineAt: Math.min(deadlineAt - 1000, Date.now() + 750),
        })
      : undefined;
    signal.throwIfAborted();
    const results = [];
    for (const row of admitted) {
      const kept = row.decisionSources?.flatMap((fact) => {
        const live = ledger?.facts
          ?.get(row.threadId + ':' + row.messageId)
          ?.find((candidate) => sameDecision(fact, candidate));
        if (!live) return [];
        return [live.line === fact.line ? fact : { ...fact, line: live.line, documentRevision: live.documentRevision }];
      });
      if (kept?.length !== row.decisionSources?.length) decisionUpdated = true;
      if (kept?.length) row.decisionSources = kept;
      else delete row.decisionSources;
      const fresh = await project(row);
      if (fresh) results.push(fresh);
      else changedSources++;
    }
    if (!(await validateBinding()) || (answer.results.length > 0 && results.length === 0)) return null;
    signal.throwIfAborted();
    const selected = answer.meta.answerSelection && binding;
    const response = boundSavedSearchAnswer(
      {
        ...answer,
        results,
        meta: {
          ...answer.meta,
          ...(changedSources ? { partial: true } : {}),
        },
      },
      answer.meta.response.budgetChars,
    );
    const result = selected
      ? boundSavedSearchAnswer(
          { ...response, meta: { ...response.meta, answerBinding: selected } },
          response.meta.response.budgetChars,
        )
      : response;
    return {
      status: 'verified' as const,
      responseJson: JSON.stringify(result),
      changedSources,
      decisionUpdated,
      readRefs: result.results.map(({ threadId, messageId, contentRevision }) => ({
        kind: 'message' as const,
        threadId,
        messageId,
        expectedRevision: contentRevision,
      })),
    };
  }

  if (!answer.results.some((row) => row.selection)) return verify();
  const references = [
    ...cardReferences,
    ...answer.results.flatMap((row) => [
      row,
      ...(row.selection?.quotation?.origin ? [row.selection.quotation.origin] : []),
    ]),
  ];
  return withPublishedAnswerSnapshot(sources, references, signal, verify);
}
