export { buildProgressiveFtsQueries } from '@clowder-ai/plugin-memory-contract';

/**
 * Split a query into the words a substring backfill may look for.
 *
 * FTS5 unicode61 misses substrings inside a token (a Chinese phrase written
 * without spaces, a compound word); the Host recovers those with LIKE scans
 * over the same rows.
 */
export function splitLexicalBackfillWords(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[\s,，。;；:：!！?？()[\]{}"'“”‘’]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2);
  return [...new Set(words)];
}
