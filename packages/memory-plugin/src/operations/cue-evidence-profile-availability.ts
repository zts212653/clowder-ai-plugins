import { createHash } from 'node:crypto';
import type { CueSourceDisplayResult } from '@clowder-ai/plugin-memory-contract/cue';
import type Database from 'better-sqlite3';
import type { readIndexedProjectCue } from '../cue/sources/canonical-project-document.js';
import type { FileProfileRepository } from '../profile/FileProfileRepository.js';
import { CURRENT_CORPUS_PROFILE_URI, CURRENT_RELATIONSHIP_PROFILE_URI } from '../profile/profile-contract.js';

type Availability = Exclude<CueSourceDisplayResult, { status: 'metadata' }>;
type Coordinate = { anchor: string; revision: string };
type EvidenceRow = {
  kind: string;
  status: string;
  title: string;
  updated_at: string;
  summary: string | null;
  source_path: string | null;
  source_hash: string | null;
  superseded_by: string | null;
};
const available = { status: 'available' } as const;
const forgotten = { status: 'not_available', invalidationReason: 'source_forgotten' } as const;
const corrected = { status: 'not_available', invalidationReason: 'source_corrected' } as const;
const revoked = { status: 'not_available', invalidationReason: 'scope_revoked' } as const;
const superseded = { status: 'not_available', invalidationReason: 'superseded' } as const;
const billingAnchor = 'LL-098';

export function createEvidenceCueAvailability(
  db: Database.Database,
  readProjectCue: ((input: Coordinate) => ReturnType<typeof readIndexedProjectCue>) | undefined,
) {
  const readBillingPrecedent = db.prepare<[string], EvidenceRow>(
    'SELECT kind,status,title,updated_at,summary,source_path,source_hash,superseded_by FROM evidence_docs WHERE anchor=?',
  );
  return async (input: Coordinate): Promise<Availability> => {
    const { anchor, revision } = input;
    // Old project-collection handles had an expiring active-turn grant. A retained transcript cannot mint that grant again.
    if (anchor.startsWith('project-collection:')) return revoked;
    if (/^(?:ADR-\d{3}|F\d{3,})$/u.test(anchor)) {
      const projected = await readProjectCue?.(input);
      if (!projected) return { status: 'not_available' };
      return projected.status === 'ok' ? available : projected;
    }
    if (anchor !== billingAnchor) return forgotten;
    const row = readBillingPrecedent.get(anchor);
    if (!row) return forgotten;
    if (row.status === 'superseded' || row.superseded_by) return superseded;
    if (row.kind !== 'lesson' || ['invalidated', 'retired', 'archived'].includes(row.status)) return forgotten;
    const hash =
      row.source_hash ||
      createHash('sha256')
        .update(
          JSON.stringify({
            anchor,
            status: row.status,
            title: row.title,
            summary: row.summary ?? undefined,
            sourcePath: row.source_path ?? undefined,
            updatedAt: row.updated_at,
          }),
        )
        .digest('hex');
    return (hash.startsWith('sha256:') ? hash : 'sha256:' + hash) === revision ? available : corrected;
  };
}

export function readProfileCueAvailability(
  repository: Pick<FileProfileRepository, 'readCapsule' | 'readCorpus'>,
  ownerUserId: string,
  { anchor, revision }: Coordinate,
): Availability {
  if (anchor.startsWith('profile:primer:') || anchor.startsWith('profile:opening-primer:')) return revoked;
  const snapshot =
    anchor === 'profile:' + CURRENT_CORPUS_PROFILE_URI
      ? repository.readCorpus(ownerUserId)
      : anchor === 'profile:' + CURRENT_RELATIONSHIP_PROFILE_URI || anchor === 'profile:opening-capsule'
        ? repository.readCapsule(ownerUserId)
        : null;
  if (!snapshot) return forgotten;
  return snapshot.revision === revision ? available : corrected;
}
