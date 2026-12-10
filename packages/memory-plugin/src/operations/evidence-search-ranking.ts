import { type EntityRegistryStore, normalizeEntityAlias } from '../entity/EntityRegistry.js';
import type { EntityMatch } from '../entity/registry-types.js';
import type { DocRow } from './evidence-database.js';
import { parseKeywordList, splitLexicalBackfillWords } from './fts.js';

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const authority = new Map([
  ['constitutional', 1.3],
  ['validated', 1.2],
  ['candidate', 1.1],
]);

export function visibleEntityQuery(registry: EntityRegistryStore, query: string, userId: string) {
  const matches = registry
    .resolveQuery(query)
    .filter(({ entityId, sourceRevision }) => registry.isCurrentVisibleRevision(entityId, sourceRevision, userId));
  if (matches.length === 0) return { matches, residualTerms: [] };

  const residual = matches
    .flatMap(({ matchedAlias, canonicalName }) => [matchedAlias, canonicalName])
    .reduce((remaining, value) => {
      const surface = normalizeEntityAlias(value);
      if (!surface) return remaining;
      if (cjk.test(surface)) return remaining.split(surface).join(' ');
      const escaped = surface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return remaining.replace(
        new RegExp('(^|[^\\p{L}\\p{N}_@-])' + escaped + '(?=$|[^\\p{L}\\p{N}_@-])', 'gu'),
        '$1 ',
      );
    }, normalizeEntityAlias(query));
  const residualTerms = splitLexicalBackfillWords(residual)
    .map((term) => term.replace(/^[^\p{L}\p{N}_@-]+|[^\p{L}\p{N}_@-]+$/gu, ''))
    .filter(Boolean);
  return { matches, residualTerms };
}

export type EntitySearchBinding = { match: EntityMatch; sourceRevision: string };

export function boostEvidenceAuthority(rows: DocRow[], query: string) {
  if (rows.length < 2) return rows;
  const normalized = query.toLowerCase();
  const words = splitLexicalBackfillWords(query);
  const protectTerms = words.length > 1 || cjk.test(query);
  const exact = rows.some(({ anchor, title, summary, keywords }) => {
    const lowerTitle = title.toLowerCase();
    if (anchor.toLowerCase() === normalized || lowerTitle === normalized) return true;
    if (!protectTerms) return false;
    const lowerKeywords = parseKeywordList(keywords).join(' ').toLowerCase();
    const fields = [lowerTitle, summary?.toLowerCase() ?? '', lowerKeywords].join(' ');
    return (
      words.every((word) => fields.includes(word)) &&
      words.some((word) => lowerTitle.includes(word) || lowerKeywords.includes(word))
    );
  });
  return exact
    ? rows
    : rows
        .map((row, rank) => ({
          row,
          score: (authority.get(row.authority ?? '') ?? 1) / (rank + 60),
        }))
        .sort((a, b) => b.score - a.score)
        .map(({ row }) => row);
}
