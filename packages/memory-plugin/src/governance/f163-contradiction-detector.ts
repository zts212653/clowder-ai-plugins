/**
 * F163 Phase C (AC-C1): Write-time contradiction detector.
 * Compares raw term-frequency vectors with the shared F163 tokenizer and cosine similarity.
 * On upsert, searches existing docs for lexical overlap and flags potential contradictions.
 */

import { cosineSimilarity, termFrequency, tokenize } from './f163-text-similarity.js';
import type { SearchHitDto } from '@clowder-ai/plugin-memory-contract';

export interface ContradictionHit {
  anchor: string;
  title: string;
  similarity: number;
  reason: string;
}

interface Searchable {
  search(query: string, kind: string): Promise<readonly SearchHitDto[]>;
}

const SIMILARITY_THRESHOLD = 0.3;

export class ContradictionDetector {
  constructor(private store: Searchable) {}

  async check(incoming: { title: string; summary?: string; kind: string }): Promise<ContradictionHit[]> {
    const incomingText = `${incoming.title} ${incoming.summary ?? ''}`.trim();
    const candidates = await this.store.search(incomingText, incoming.kind);

    const incomingTf = termFrequency(tokenize(incomingText));

    return candidates
      .map((c) => {
        const candidateText = `${c.title} ${c.snippet ?? ''}`.trim();
        const candidateTf = termFrequency(tokenize(candidateText));
        const sim = cosineSimilarity(incomingTf, candidateTf);
        return { anchor: c.anchor, title: c.title, similarity: sim, reason: 'lexical_overlap' };
      })
      .filter((h) => h.similarity > SIMILARITY_THRESHOLD)
      .sort((a, b) => b.similarity - a.similarity);
  }
}
