import { createHash } from 'node:crypto';
import type { RelationshipCard } from '@clowder-ai/plugin-memory-contract/people';
export function personMemoryCardRevision(card: RelationshipCard): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(card)).digest('hex')}`;
}
