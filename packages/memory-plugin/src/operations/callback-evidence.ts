import { setImmediate } from 'node:timers/promises';
import {
  callbackEvidenceDispatchSchema,
  callbackEvidenceResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type Database from 'better-sqlite3';
import { type EntityRegistryStore, normalizeEntityAlias } from '../entity/EntityRegistry.js';
import { freezeFlags } from '../governance/f163-types.js';
import type { MemoryHostPorts } from '../host-port.js';
import { rankCallbackConsumption } from './callback-evidence-ranking.js';
import { createEvidenceReader, type DocRow } from './evidence-database.js';
import {
  buildProgressiveFtsQueries,
  chineseDocumentWords,
  parseKeywordList,
  rankChineseDocumentBackfillRows,
  rankLexicalBackfillRows,
  splitLexicalBackfillWords,
} from './fts.js';
import { searchFilters } from './search.js';

const temporalStatuses = new Set(['superseded', 'drifted', 'stale', 'historical', 'retired', 'invalidated']);
const weights = new Map([
  ['constitutional', 1.3],
  ['validated', 1.2],
  ['candidate', 1.1],
]);
const types = {
  decision: 'decision',
  plan: 'phase',
  feature: 'feature',
  architecture: 'architecture',
  lesson: 'lesson',
  research: 'research',
  diary: 'diary',
  'pack-knowledge': 'knowledge',
  session: 'discussion',
  thread: 'discussion',
  discussion: 'discussion',
} as const;
const defaults = { includePullOnly: true };

function keywordsMatch(row: DocRow, words: string[]): boolean {
  const title = row.title.toLowerCase();
  const keywords = parseKeywordList(row.keywords).join(' ').toLowerCase();
  const fields = [title, (row.summary ?? '').toLowerCase(), keywords].join(' ');
  return (
    words.every((word) => fields.includes(word)) &&
    words.some((word) => title.includes(word) || keywords.includes(word))
  );
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export async function dispatchCallbackEvidence(
  db: Database.Database,
  entityRegistry: EntityRegistryStore,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  value: unknown,
) {
  const {
    input: { query, limit },
  } = callbackEvidenceDispatchSchema.parse(value);
  const { viewer, userId } = await source.caller();
  if (viewer.type !== 'cat') throw new Error('Evidence callback scope required');
  const flags = freezeFlags();
  const reader = createEvidenceReader(db);
  const filters = {
    ...searchFilters(defaults),
    includeBackstop: flags.compression === 'off',
  };
  const checkpoint = async () => {
    await setImmediate();
    await source.assertCurrent();
  };

  const found = new Map<string, DocRow>();
  function add(rows: DocRow[]) {
    for (const row of rows) if (!found.has(row.anchor)) found.set(row.anchor, row);
  }
  const exact = reader.exactAnchor(query, filters);
  add(exact);
  for (const ftsQuery of buildProgressiveFtsQueries(query)) {
    await checkpoint();
    const rows = reader.fts(ftsQuery, filters, limit, { callbackOrder: true });
    if (rows.length > 0) {
      add(rows);
      break;
    }
  }
  const literalWords = splitLexicalBackfillWords(query);
  const documentWords = chineseDocumentWords(query);
  if (literalWords.length > 0 && (found.size === 0 || documentWords)) {
    await checkpoint();
    const rows = reader.lexicalBackfill(literalWords, filters, undefined, documentWords);
    const matchedLiterally = new Set(rows.filter((row) => row.literal_backfill_match === 1).map((row) => row.anchor));
    const ranked = documentWords
      ? rankChineseDocumentBackfillRows(rows, literalWords, documentWords, matchedLiterally)
      : rankLexicalBackfillRows(rows, literalWords).rows;
    add(ranked);
    const ranks = new Map(ranked.map((row, rank) => [row.anchor, rank]));
    const ordered = [...found.values()].sort(
      (left, right) =>
        Number(right.anchor === exact[0]?.anchor) - Number(left.anchor === exact[0]?.anchor) ||
        Number(keywordsMatch(right, literalWords)) - Number(keywordsMatch(left, literalWords)) ||
        (ranks.get(left.anchor) ?? ranked.length) - (ranks.get(right.anchor) ?? ranked.length),
    );
    found.clear();
    add(ordered);
  }

  const matches = entityRegistry
    .resolveQuery(query)
    .filter(({ entityId, sourceRevision }) =>
      entityRegistry.isCurrentVisibleRevision(entityId, sourceRevision, userId),
    );
  const residualTerms =
    matches.length === 0
      ? []
      : splitLexicalBackfillWords(
          matches
            .flatMap(({ canonicalName, matchedAlias }) => [canonicalName, matchedAlias])
            .reduce((remaining, surface) => {
              const plain = normalizeEntityAlias(surface);
              if (!plain) return remaining;
              if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(plain)) {
                return remaining.split(plain).join(' ');
              }
              const escaped = plain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              return remaining.replace(
                new RegExp('(^|[^\\p{L}\\p{N}_@-])' + escaped + '(?=$|[^\\p{L}\\p{N}_@-])', 'gu'),
                '$1 ',
              );
            }, normalizeEntityAlias(query)),
        )
          .map((term) => term.replace(/^[^\p{L}\p{N}_@-]+|[^\p{L}\p{N}_@-]+$/gu, ''))
          .filter(Boolean);
  const { anchors } = entityRegistry.findMentionAnchors(matches, limit, {
    suppressBackstop: !filters.includeBackstop,
    residualTerms,
  });
  add(reader.byAnchors(anchors, filters));
  await checkpoint();

  const rows = [...found.values()];
  const protectedAnchors = new Set(
    rows
      .filter(
        (row) =>
          row.anchor.toLowerCase() === query.toLowerCase() ||
          ((literalWords.length > 1 || documentWords !== undefined) && keywordsMatch(row, literalWords)),
      )
      .map((row) => row.anchor),
  );
  if (flags.authorityBoost === 'on' && protectedAnchors.size === 0) {
    const scores = new Map(
      rows.map((row, index) => [row.anchor, (weights.get(row.authority ?? '') ?? 1) / (index + 60)]),
    );
    rows.sort((left, right) => (scores.get(right.anchor) ?? 0) - (scores.get(left.anchor) ?? 0));
  }
  const demotion = (row: DocRow) =>
    row.authority !== 'constitutional' && (row.superseded_by !== null || temporalStatuses.has(row.status));
  rows.sort((left, right) => Number(demotion(left)) - Number(demotion(right)));
  const selected = rankCallbackConsumption(db, rows.slice(0, limit), protectedAnchors);
  selected.sort((left, right) => Number(demotion(left)) - Number(demotion(right)));
  if (selected.some((row) => row.activation === 'pull_only')) {
    const ranks = new Map(
      selected.map((row, index) => [row.anchor, (1 / (index + 60)) * (row.activation === 'pull_only' ? 0.95 : 1)]),
    );
    selected.sort((left, right) => (ranks.get(right.anchor) ?? 0) - (ranks.get(left.anchor) ?? 0));
  }
  const q = normalize(query);
  const tokens = q.split(/[^\p{L}\p{N}:._/-]+/u);
  const results = selected.map((row, index) => {
    const anchor = normalize(row.anchor);
    const title = normalize(row.title);
    const state =
      anchor === q || tokens.includes(anchor)
        ? 'exact_anchor'
        : title === q
          ? 'exact_title'
          : q.length >= 2 &&
              [title, row.summary ?? '', ...parseKeywordList(row.keywords)].some((text) => normalize(text).includes(q))
            ? 'phrase'
            : 'unknown';
    const sourceType = Object.hasOwn(types, row.kind) ? types[row.kind as keyof typeof types] : 'commit';
    return {
      title: row.title,
      anchor: row.anchor,
      snippet: row.summary ?? '',
      matchRank: index <= 1 ? 'high' : index <= 4 ? 'mid' : 'low',
      rank: index + 1,
      relevance: { state },
      sourceType,
      ...(row.authority ? { authority: row.authority } : {}),
      ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
    };
  });
  return callbackEvidenceResultSchema.parse({ results, degraded: false });
}
