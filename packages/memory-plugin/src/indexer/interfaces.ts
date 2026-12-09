import type { MemoryIndexDocument } from '@clowder-ai/plugin-memory-contract/maintenance';

export const EVIDENCE_KINDS = [
  'feature',
  'decision',
  'plan',
  'session',
  'lesson',
  'thread',
  'discussion',
  'research',
  'architecture',
  'diary',
  'pack-knowledge',
] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export type EvidenceStatus =
  | 'active'
  | 'done'
  | 'archived'
  | 'review'
  | 'invalidated'
  | 'superseded'
  | 'drifted'
  | 'stale'
  | 'historical'
  | 'retired';

// ── F152 Phase A: Provenance + Scanner types ────────────────────────

export type ProvenanceTier = 'authoritative' | 'derived' | 'soft_clue';

export interface Provenance {
  tier: ProvenanceTier;
  source: string;
}

export interface ScannedEvidence {
  item: Omit<EvidenceItem, 'sourceHash'>;
  provenance: Provenance;
  rawContent: string;
  passages: string[];
}

export interface RepoScanner {
  discover(projectRoot: string, options?: Record<string, unknown>): ScannedEvidence[];
}


export type EvidenceItem = Omit<MemoryIndexDocument, 'authority' | 'kind' | 'status' | 'provenance'> & {
  authority?: string;
  kind: EvidenceKind;
  status: EvidenceStatus;
  provenance?: Provenance;
};

export type Edge = {
  fromAnchor: string;
  toAnchor: string;
  relation: 'supersedes' | 'related_to' | 'related' | 'wikilink' | 'doc_link' | 'feature_ref';
  provenance: 'frontmatter' | 'content';
};
