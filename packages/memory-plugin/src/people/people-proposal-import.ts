import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { decodePeopleDecisionStorageKey } from './people-decision-storage.js';
import type { PrivatePeopleKey } from './people-private-store.js';
import {
  buildHumanDispositionLedgerReceipt, humanDispositionLedgerReceiptSchema, peopleApprovalEnvelopeSchema,
  captureCandidateIdSchema, peopleDecisionReceiptSchema, peopleUndoReceiptSchema, personForgetRequestIdSchema,
  personIdentitySchema, personMemoryDeletionReceiptSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { parseStoredCandidate } from './person-memory-decision-types.js';

const scored = z.tuple([z.string(), z.number().finite()]).array();
const ownerRows = z.object({
  ownerUserId: z.string().min(1),
  values: z.record(z.string(), z.string()),
  sets: z.record(z.string(), z.string().array()).optional(),
  sorted: z.record(z.string(), scored).optional(),
}).strict();
const f281Rows = z.object({
  receipts: z.record(z.string(), z.string()),
  episodes: scored,
  subjects: z.record(z.string(), scored),
}).strict();
const legacy = z.discriminatedUnion('v', [
  z.object({ v: z.literal(1), owners: z.array(ownerRows) }).strict(),
  z.object({ v: z.literal(2), owners: z.array(ownerRows.extend({ f281: f281Rows.optional() })) }).strict(),
]);

function readDispositionRows(
  owner: string,
  values: { key: PrivatePeopleKey; value: string }[],
  { receipts, episodes, subjects }: z.infer<typeof f281Rows>,
) {
  // The three collections are saved independently from the legacy ledger.
  // Matching an embedded candidate episode alone cannot establish historical custody.
  const candidates = new Map(values.flatMap(({ key, value }) => {
    if (key.family !== 'candidate') return [];
    const entry = parseStoredCandidate(value)?.humanDispositionLedgerEntry;
    return entry ? [[entry.episode.sourceRef, entry] as const] : [];
  }));
  const ownerIndex = new Map(episodes);
  const subjectIndexes = new Map(Object.entries(subjects).map(([subject, entries]) => [subject, new Map(entries)]));
  if (ownerIndex.size !== episodes.length ||
    [...subjectIndexes].some(([subject, entries]) => entries.size !== subjects[subject].length) ||
    episodes.length !== Object.keys(receipts).length ||
    Object.values(subjects).reduce((count, rows) => count + rows.length, 0) !== episodes.length) {
    throw new Error('invalid F281 historical receipt indexes');
  }
  return Object.entries(receipts).map(([sourceRef, raw]) => {
    const receipt = humanDispositionLedgerReceiptSchema.parse(JSON.parse(raw));
    const candidate = candidates.get(sourceRef);
    if (!candidate || candidate.episode.ownerUserId !== owner || receipt.sourceRef !== sourceRef ||
      raw !== JSON.stringify(buildHumanDispositionLedgerReceipt(candidate)) ||
      ownerIndex.get(sourceRef) !== receipt.decidedAt ||
      subjectIndexes.get(receipt.subjectRef)?.get(sourceRef) !== receipt.decidedAt) {
      throw new Error('F281 historical receipt does not match its candidate and indexes');
    }
    return { ...receipt, raw };
  });
}

const auxiliaries = new Map([
  ['suppression', 'suppression'], ['suppression-subject', 'suppressionSubject'],
  ['disposition-lineage', 'dispositionBinding'], ['disposition-lineage-handle', 'dispositionLocator'],
  ['disposition-receipt', 'dispositionDecisionLocator'], ['proposal-forget-fence', 'proposalForgetFence'],
  ['owner-action-receipt', 'ownerActionReceipt'], ['owner-action-generation', 'ownerActionGeneration'],
  ['event-successor', 'eventSuccessor'], ['forget-receipt', 'forgetReceipt'], ['redaction', 'redaction'],
  ['correction', 'correction'], ['amendment', 'amendment'], ['candidate-decisions', 'candidateDecisions'],
  ['target-candidates', 'targetCandidates'],
] as const);
function decode(owner: string, coordinate: string): PrivatePeopleKey {
  const [domain, family, ownerEncoded, part, extra] = coordinate.split(':');
  if (domain === 'person-memory' && family === 'proposal-forget-receipt') {
    if (ownerEncoded !== encodeURIComponent(owner) || !part || !extra || coordinate.split(':').length !== 5)
      throw new Error('invalid legacy proposal forget receipt coordinate');
    return {
      family: 'proposalForgetReceipt', id: captureCandidateIdSchema.parse(decodeURIComponent(part)),
      part: personForgetRequestIdSchema.parse(decodeURIComponent(extra)),
    };
  }
  const mapped = auxiliaries.get(family as Parameters<typeof auxiliaries.get>[0]);
  if (domain === 'person-memory' && mapped) {
    if (ownerEncoded !== encodeURIComponent(owner) || !part || extra !== undefined)
      throw new Error('foreign legacy people owner coordinate');
    const id = mapped === 'suppressionSubject' ? Buffer.from(part, 'base64url').toString('utf8') : decodeURIComponent(part);
    return { family: mapped, id };
  }
  return decodePeopleDecisionStorageKey(owner, coordinate);
}

export async function readC2PeopleProposalExport(dataPath: string) {
  const file = join(dataPath, 'legacy-people-proposals.json');
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return [];
  if (!entry.isFile()) throw new Error('legacy people proposal export is not a regular file');
  const found = legacy.parse(JSON.parse(await readFile(file, 'utf8')));
  const ownerIds = new Set<string>();
  return found.owners.map((owner) => {
    const { ownerUserId, values, sets = {}, sorted = {} } = owner;
    if (ownerIds.has(ownerUserId)) throw new Error('duplicate legacy people owner');
    ownerIds.add(ownerUserId);
    const batch = {
      ownerUserId,
      values: Object.entries(values).map(([name, value]) => {
        const key = decode(ownerUserId, name);
        if (key.family === 'candidateOwner' && value !== ownerUserId) throw new Error('legacy candidate owner mismatch');
        if (key.family === 'candidate') {
          const row = parseStoredCandidate(value);
          if (!row || row.candidateId !== key.id || row.ownerUserId !== ownerUserId)
            throw new Error('legacy people candidate identity mismatch');
          if (row.publication.state === 'anchored') {
            const envelope = peopleApprovalEnvelopeSchema.parse(row.publication.envelope);
            if (envelope.canonicalProposalId !== key.id || envelope.ownerUserId !== ownerUserId ||
              envelope.requesterCatId !== row.requesterCatId || envelope.createdAt !== row.createdAt ||
              envelope.originRef.threadId !== row.sourceMessageRef.threadId ||
              envelope.originRef.messageId !== row.sourceMessageRef.messageId)
              throw new Error('legacy people candidate identity mismatch');
          }
        }
        if (key.family === 'person') {
          const row = personIdentitySchema.parse(JSON.parse(value));
          if (row.personId !== key.id || row.ownerUserId !== ownerUserId)
            throw new Error('legacy people identity mismatch');
        }
        if (key.family === 'decision') {
          const row = peopleDecisionReceiptSchema.parse(JSON.parse(value));
          if (row.candidateId !== key.id || row.decisionId !== key.part)
            throw new Error('legacy people decision receipt mismatch');
        }
        if (key.family === 'undo') {
          const row = peopleUndoReceiptSchema.parse(JSON.parse(value));
          if (row.candidateId !== key.id || row.requestId !== key.part)
            throw new Error('legacy people undo receipt mismatch');
        }
        if (key.family === 'proposalForgetReceipt') {
          const row = personMemoryDeletionReceiptSchema.parse(JSON.parse(value));
          if (row.ownerUserId !== ownerUserId || row.requestId !== key.part)
            throw new Error('legacy people proposal forget receipt mismatch');
        }
        return { key, value };
      }),
      members: [
        ...Object.entries(sets).map(([name, members]) => {
          const key = decode(ownerUserId, name);
          return { key, members: members.map(member => ({
            value: key.family === 'personArtifacts' ? decode(ownerUserId, member) : member,
            score: null,
          })) };
        }),
        ...Object.entries(sorted).map(([name, members]) => ({
          key: decode(ownerUserId, name), members: members.map(([value, score]) => ({ value, score })),
        })),
      ],
    };
    return 'f281' in owner && owner.f281
      ? { ...batch, disposition: readDispositionRows(ownerUserId, batch.values, owner.f281) }
      : batch;
  });
}
