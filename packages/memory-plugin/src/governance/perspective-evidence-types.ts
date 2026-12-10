import type { SearchOptionsDto } from '@clowder-ai/plugin-memory-contract';

import type { PerspectiveReadRef } from '@clowder-ai/plugin-memory-contract/library';

export type SearchDimension = 'project' | 'global' | 'all' | 'library' | 'collection';
export type SearchOptions = SearchOptionsDto & { dimension?: SearchDimension; collections?: string[] };
export type ReadRef = PerspectiveReadRef;
export interface EvidenceDrillDown { tool: string; params: Record<string, unknown>; hint: string }
export interface EvidenceItem {
  anchor: string;
  title: string;
  summary?: string;
  sourcePath?: string;
  drillDown?: EvidenceDrillDown;
  readRef?: ReadRef;
}
export interface SearchExecutionMeta {
  degraded: boolean;
  degradeReason?: string;
  effectiveMode?: 'lexical' | 'semantic' | 'hybrid';
}
export interface EvidenceSearchExecution { items: EvidenceItem[]; meta: SearchExecutionMeta }
