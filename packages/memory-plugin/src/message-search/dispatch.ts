import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import {
  canonicalSearchCandidateSchema,
  type CanonicalSearchCandidate,
  type MessagePassageCandidate,
  messageSearchDispatchSchema,
  type MessageSearchInput,
  type MessageSearchResponse,
} from '@clowder-ai/plugin-memory-contract/search';
import type Database from 'better-sqlite3';

import type { MemoryHostPorts } from '../host-port.js';
import { createEvidenceReader } from '../operations/evidence-database.js';
import {
  fuseByReciprocalRank,
  generationStillCurrent,
  nearestPassages,
  parsePassageVectorKey,
  readGenerationEpoch,
  vectorIdentityMatches,
} from '../operations/vectors.js';
import { boundSearchResponse } from './message-search-response.js';
import { lexicalMessagePassages } from './message-passage-lexical.js';
import { readMessagePassageState } from './message-passage-state.js';
import type { PassageResult } from './passage-types.js';

const CANDIDATE_LIMIT = 2000;
const TIME_WINDOW = 32;
const WAVE = 8;
const VECTOR_BUDGET_MS = 2_000;
const ADMISSION_RESERVE_MS = 2_000;
const REQUEST_BUDGET_MS = 15_000;
const projectionOutput = canonicalSearchCandidateSchema.nullable().array();

export async function dispatchMessageSearch(
  db: Database.Database,
  source: Required<Pick<MemoryHostPorts['memorySource'], 'admitMessageSearch' | 'projectMessageSearchCandidates'>> &
    Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'lookupMessageSearchDecisions'>,
  embedding: MemoryHostPorts['memoryEmbedding'],
  value: unknown,
  signal?: AbortSignal,
): Promise<MessageSearchResponse> {
  const { input } = messageSearchDispatchSchema.parse(value);
  const { query, threadId, limit = 20, sort = 'relevance', mode = 'hybrid' } = input;
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  const cutoff = deadline - ADMISSION_RESERVE_MS;
  const publishCutoff = deadline - 100;
  const bounds = async <T>(until: number, run: () => T | Promise<T>) => readBefore(until, signal, run);
  const admission = await bounds(cutoff, () => source.admitMessageSearch({ threadId }));
  if (!admission) throw new DOMException('Message search visibility admission timed out', 'TimeoutError');

  const from = input.dateFrom ? dateValue(input.dateFrom, false) : undefined;
  const to = input.dateTo ? dateValue(input.dateTo, true) : undefined;
  const threadIds = new Set(admission.threadIds.filter((candidate) => !threadId || candidate === threadId));
  const anchors = new Set([...threadIds].map((id) => `thread-${id}`));
  const indexOptions = { sort: 'relevance' as const, dateFrom: from, dateTo: to, excludeSource: admission.excludedSource };
  const lexicalStarted = performance.now();
  const lexical = lexicalMessagePassages(db, query, indexOptions, anchors, CANDIDATE_LIMIT).slice(0, CANDIDATE_LIMIT);
  const lexicalMs = performance.now() - lexicalStarted;

  const candidateOf = (passage: PassageResult, match: MessagePassageCandidate['match']): MessagePassageCandidate | null => {
    if (!anchors.has(passage.docAnchor) || !passage.passageId.startsWith('msg-')) return null;
    const threadId = passage.docAnchor.slice('thread-'.length);
    const messageId = passage.passageId.slice('msg-'.length);
    if (!messageId || !threadId || (admission.excludedSource?.threadId === threadId && admission.excludedSource.messageId === messageId)) return null;
    if (!readMessagePassageState(db, passage).current) return null;
    return {
      docAnchor: passage.docAnchor,
      passageId: passage.passageId,
      threadId,
      messageId,
      content: passage.content,
      speaker: passage.speaker ?? undefined,
      createdAt: passage.createdAt ?? undefined,
      match,
    };
  };

  let effectiveMode = mode;
  let degradeReason: string | undefined;
  let vectorUsed = false;
  let ordered = lexical.map((row) => candidateOf(row, 'lexical')).filter((row) => row !== null);
  if (mode !== 'lexical' && anchors.size) {
    if (!embedding) degradeReason = 'passage_embedding_unavailable';
    else if (Date.now() + VECTOR_BUDGET_MS + lexicalMs >= cutoff) degradeReason = 'passage_vector_admission_budget_insufficient';
    else {
      const vector = await bounds(Date.now() + VECTOR_BUDGET_MS, () => embedding.embedQuery(query))
        .catch((error: unknown) => {
          signal?.throwIfAborted();
          degradeReason = 'passage_vector_search_error';
          return null;
        });
      if (vector === undefined) degradeReason = 'passage_vector_budget_exhausted';
      else if (vector === null) degradeReason ??= 'passage_embedding_unavailable';
      else {
        try {
          if (!vectorIdentityMatches(db, vector)) throw new Error('Passage vector identity changed');
          const epoch = readGenerationEpoch(db, vector);
          const keys = nearestPassages(db, vector, CANDIDATE_LIMIT).flatMap(({ passageKey }) => {
            const key = parsePassageVectorKey(passageKey);
            return key && anchors.has(key.docAnchor) ? [key] : [];
          });
          const semantic = createEvidenceReader(db).passagesByKeys(keys, {
            kind: 'thread',
            excludeSessionAndThread: false,
            threadAnchor: threadId ? `thread-${threadId}` : undefined,
            dateFrom: undefined,
            dateTo: undefined,
            includePullOnly: true,
          }).flatMap((row) => {
            if ((from || to) && row.created_at === null) return [];
            if (row.created_at && ((from && row.created_at < from) || (to && row.created_at > to))) return [];
            const passage = candidateOf({
              docAnchor: row.doc_anchor,
              passageId: row.passage_id,
              content: row.content,
              speaker: row.speaker,
              createdAt: row.created_at,
            }, 'semantic');
            return passage ? [passage] : [];
          });
          if (!generationStillCurrent(db, vector, epoch)) throw new Error('Passage vector generation retired');
          vectorUsed = true;
          if (mode === 'semantic') ordered = semantic;
          else {
            const key = (passage: MessagePassageCandidate) => JSON.stringify([passage.docAnchor, passage.passageId]);
            const lexicalIds = new Set(ordered.map(key));
            const combined = new Map(ordered.map((row) => [key(row), row]));
            for (const row of semantic) {
              const id = key(row);
              combined.set(id, lexicalIds.has(id) ? { ...row, match: 'hybrid' } : row);
            }
            ordered = fuseByReciprocalRank(query, [...lexicalIds], semantic.map(key)).slice(0, CANDIDATE_LIMIT)
              .flatMap((id) => combined.get(id) ?? []);
          }
        } catch {
          degradeReason = 'passage_vector_search_error';
        }
      }
    }
    if (degradeReason) effectiveMode = 'lexical';
  }

  const toProject = (row: MessagePassageCandidate) => {
    const state = readMessagePassageState(db, row);
    return state.current ? [{ ...row, suppressThreadTitle: state.suppressThreadTitle }] : [];
  };
  const project = async (candidates: MessagePassageCandidate[]) => {
    if (!candidates.length) return [];
    const rows = projectionOutput.parse(await source.projectMessageSearchCandidates({ query, candidates }));
    if (rows.length !== candidates.length) throw new Error('Search projection changed candidate cardinality');
    return rows.flatMap((row, index) => {
      const candidate = candidates[index]!;
      if (!row || row.threadId !== candidate.threadId || row.messageId !== candidate.messageId ||
          row.result.threadId !== candidate.threadId || row.result.messageId !== candidate.messageId ||
          row.result.contentRevision !== row.contentRevision || !readMessagePassageState(db, candidate).current) return [];
      if ((from && row.result.timestamp < Date.parse(from)) || (to && row.result.timestamp > Date.parse(to))) return [];
      return [{ ...row, candidate }];
    });
  };

  const searchLimit = sort === 'time' ? TIME_WINDOW : limit + 1;
  const seen = new Set<string>();
  const canonical: CanonicalSearchCandidate[] = [];
  let stoppedEarly = false;
  let projectionWaveMs = 0;
  for (let offset = 0; offset < ordered.length && canonical.length < searchLimit;) {
    signal?.throwIfAborted();
    if (Date.now() + projectionWaveMs >= cutoff) {
      stoppedEarly = true;
      break;
    }
    const width = Math.min(WAVE, searchLimit - canonical.length);
    const wave = ordered.slice(offset, offset + width)
      .flatMap((candidate) => seen.has(JSON.stringify([candidate.threadId, candidate.messageId])) ? [] : toProject(candidate));
    offset += width;
    const started = Date.now();
    const results = await bounds(cutoff, () => project(wave));
    projectionWaveMs = Math.max(projectionWaveMs, Date.now() - started);
    if (!results) {
      stoppedEarly = true;
      break;
    }
    for (const row of results) {
      const key = JSON.stringify([row.threadId, row.messageId]);
      if (seen.has(key)) continue;
      seen.add(key);
      canonical.push(row);
    }
  }
  if (sort === 'time') {
    canonical.sort((a, b) => a.result.timestamp - b.result.timestamp ||
      a.threadId.localeCompare(b.threadId) || a.messageId.localeCompare(b.messageId));
  }

  const coordinates = canonical.slice(0, limit + 1).map(({ threadId, messageId }) => ({ threadId, messageId }));
  const lookup = source.lookupMessageSearchDecisions;
  const labels = lookup && coordinates.length && Date.now() < cutoff
    ? await bounds(cutoff, () => lookup({ coordinates })).catch(() => undefined)
    : undefined;
  const indexReady = labels?.status === 'ready' &&
    labels.facts.length === coordinates.length && JSON.stringify(labels.facts).length <= 24_000;

  await bounds(publishCutoff, async () => {
    await source.assertCurrent();
    return true;
  }).then((active) => {
    if (!active) throw new DOMException('Message search source admission budget exhausted', 'TimeoutError');
  });
  const results: MessageSearchResponse['results'] = [];
  let finalReadMs = 0;
  for (const [index, row] of canonical.entries()) {
    signal?.throwIfAborted();
    if (Date.now() + finalReadMs >= publishCutoff) {
      stoppedEarly = true;
      break;
    }
    const started = Date.now();
    const fresh = await bounds(publishCutoff, () => project(toProject(row.candidate)));
    finalReadMs = Math.max(finalReadMs, Date.now() - started);
    if (!fresh) {
      stoppedEarly = true;
      break;
    }
    const current = fresh[0];
    if (!current || current.contentRevision !== row.contentRevision) continue;
    const facts = indexReady ? labels.facts[index] : undefined;
    results.push(facts?.length ? { ...current.result, decisionSources: facts } : current.result);
    if (results.length > limit) break;
  }
  if (!results.length && stoppedEarly) throw new DOMException('No source completed final admission', 'TimeoutError');
  await source.assertCurrent();
  signal?.throwIfAborted();
  return boundSearchResponse({
    searchId: randomUUID(),
    query,
    results: results.slice(0, limit),
    meta: {
      scope: threadId ? 'thread' : 'global',
      ...(threadId ? { threadId } : {}),
      sort,
      requestedMode: mode,
      effectiveMode,
      degraded: degradeReason !== undefined,
      ...(degradeReason ? { degradeReason } : {}),
      partial: true,
      hasMore: stoppedEarly || results.length > limit,
      candidateLimit: CANDIDATE_LIMIT,
      semanticCandidatesLimited: vectorUsed,
      sourceCoverage: 'unknown',
      freshness: 'unknown',
      resultKind: 'sources',
      ...(sort === 'time' ? { timeWindow: { limit: TIME_WINDOW, admitted: canonical.length, complete: canonical.length === TIME_WINDOW } } : {}),
      decisionIndex: indexReady
        ? { status: 'ready', ...(labels.revision ? { revision: labels.revision } : {}) }
        : { status: 'unavailable' },
      response: { budgetChars: 24_000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
    },
  });
}

function dateValue(value: NonNullable<MessageSearchInput['dateFrom']>, endOfDay: boolean): string {
  return new Date(value.length === 10 && endOfDay ? `${value}T23:59:59.999Z` : value).toISOString();
}

async function readBefore<T>(until: number, signal: AbortSignal | undefined, read: () => T | Promise<T>): Promise<T | undefined> {
  signal?.throwIfAborted();
  const time = until - Date.now();
  if (time <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      timer = setTimeout(() => resolve(undefined), time);
      if (signal) {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      }
      Promise.resolve().then(read).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}
