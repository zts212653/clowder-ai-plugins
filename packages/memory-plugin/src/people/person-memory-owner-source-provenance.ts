import { createHash } from 'node:crypto';
import {
  type MaterializationAuthority,
  ownerMemoryActionEvidenceSchema,
  type OwnerMessageSourceProjection,
  type ResolvedPersonMemorySource,
} from '@clowder-ai/plugin-memory-contract/people';
import type { OwnerArtifactResolution } from './PersonMemoryOwnerSourceReader.js';

// First main release with quote-aware proofs, see a2e68aaf0f3b29ab6b707152ceab2d4f9b06204d.
const QUOTE_AWARE_MAIN_INTRODUCED_AT = Date.parse('2026-09-25T00:46:36.000Z');

export function hasHistoricalBodyApproval(
  item: { ownerUserId: string; recordedAt?: number; materializedBy?: MaterializationAuthority },
  ownerUserId: string,
): boolean {
  const approval = item.materializedBy;
  return item.ownerUserId === ownerUserId &&
    approval?.kind === 'card_approval' &&
    Number.isSafeInteger(item.recordedAt) &&
    Number.isSafeInteger(approval.authorizedAt) &&
    approval.authorizedAt > 0 &&
    approval.authorizedAt < QUOTE_AWARE_MAIN_INTRODUCED_AT &&
    item.recordedAt === approval.authorizedAt;
}

export const normalizeOwnerMessageText = (value: string) => value.normalize('NFKC').trim();

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function digestPersonMemorySourceMaterial(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? normalizeOwnerMessageText(value) : stableJson(value)).digest('hex');
}

export function ownerAttachmentTranscript(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const value = block as Record<string, unknown>;
  if (value.type === 'text' && typeof value.text === 'string') return value.text;
  if (value.type === 'code' && typeof value.code === 'string') return value.code;
  if (value.type === 'image' && typeof value.alt === 'string') return value.alt;
  if (value.kind === 'media_gallery' && Array.isArray(value.items)) {
    return value.items
      .flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const media = item as Record<string, unknown>;
        return [media.alt, media.caption].filter((part): part is string => typeof part === 'string');
      })
      .join('\n');
  }
  if (value.kind === 'audio' && typeof value.text === 'string') return value.text;
  if (value.kind === 'file' && typeof value.fileName === 'string') return value.fileName;
  return '';
}

export function explicitlyConfirmsAccuracy(segments: readonly string[]): boolean {
  if (segments.some((text) => /(?:不对|不准确|未确认|not correct|inaccurate)/iu.test(text))) return false;
  return segments.some((text) =>
    /(?:^|[\s，,。.!！])(?:对|是的|没错)(?:[\s，,。.!！]|$)|(?:转写|记录|内容).{0,24}(?:准确|没错|已确认)|\bconfirm(?:ed)?\b/iu.test(
      text,
    ),
  );
}

export function ownerMessageTextProof(message: OwnerMessageSourceProjection) {
  const body = normalizeOwnerMessageText(message.content);
  const quoteComments = message.quoteComments.flatMap(({ contentBlockIndex, attachment }) => {
    const comment = normalizeOwnerMessageText(attachment.comment);
    return comment ? [{ contentBlockIndex, attachment: { ...attachment, comment } }] : [];
  });
  const segments = [body, ...quoteComments.map(({ attachment }) => attachment.comment)];
  const messageProof = quoteComments.length ? { domain: 'f276-owner-message-text-v2', body, quoteComments } : body;
  return { body, segments, messageProof };
}

export function resolveOwnerMessageExcerptSegment(segments: readonly string[], excerpt: string): string | null {
  const normalized = normalizeOwnerMessageText(excerpt);
  if (!normalized) return null;
  const matches = segments.filter((text) => text.includes(normalized));
  return matches.length === 1 ? matches[0] : null;
}

function matchesProof(expected: string, current: unknown, historical?: unknown): boolean {
  return expected === digestPersonMemorySourceMaterial(current) ||
    (historical !== undefined && expected === digestPersonMemorySourceMaterial(historical));
}

export async function sourceProofRejection(
  source: ResolvedPersonMemorySource,
  message: OwnerMessageSourceProjection,
  historicalBodyApproved: boolean,
  readArtifact?: (input: { artifactLocator: string }) => Promise<OwnerArtifactResolution | null>,
): Promise<string | null> {
  if (source.kind === 'message_attachment') {
    const transcript = normalizeOwnerMessageText(ownerAttachmentTranscript(message.selectedAttachment));
    if (!transcript.includes(normalizeOwnerMessageText(source.boundedTranscript))) return 'attachment_transcript_mismatch';
    return matchesProof(source.resolvedDigest, message.selectedAttachment) ? null : 'source_digest_mismatch';
  }

  const { body, segments, messageProof } = ownerMessageTextProof(message);
  if (source.kind === 'message_text') {
    if (!resolveOwnerMessageExcerptSegment(segments, source.excerpt)) return 'source_excerpt_mismatch';
    const bodyProof = historicalBodyApproved && body.includes(normalizeOwnerMessageText(source.excerpt)) ? body : undefined;
    return matchesProof(source.resolvedDigest, messageProof, bodyProof) ? null : 'source_digest_mismatch';
  }

  if (!explicitlyConfirmsAccuracy(segments)) {
    return source.kind === 'owner_private_artifact' ? 'invalid_artifact_confirmation' : 'invalid_transcript_confirmation';
  }
  let confirmation: { transcript: string } | { artifactDigest: string };
  if (source.kind === 'owner_confirmed_transcript') {
    confirmation = { transcript: normalizeOwnerMessageText(source.transcript) };
  } else {
    const artifact = await readArtifact?.({ artifactLocator: source.artifactLocator });
    if (!artifact || !normalizeOwnerMessageText(artifact.boundedText).includes(normalizeOwnerMessageText(source.boundedExcerpt))) {
      return 'invalid_private_artifact';
    }
    confirmation = { artifactDigest: artifact.digest };
  }

  const historical = historicalBodyApproved && explicitlyConfirmsAccuracy([body])
    ? { ...confirmation, confirmation: body }
    : undefined;
  return matchesProof(source.resolvedDigest, { ...confirmation, confirmation: messageProof }, historical)
    ? null
    : 'source_drift';
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)]),
  );
}

export function storedOwnerActionTime(
  ownerUserId: string,
  evidence: Extract<MaterializationAuthority, { kind: 'owner_memory_action' }>,
  expectedItemId: string | undefined,
): number | null {
  const parsed = ownerMemoryActionEvidenceSchema.safeParse(evidence);
  if (!parsed.success || parsed.data.ownerUserId !== ownerUserId || parsed.data.target.itemId !== expectedItemId) {
    return null;
  }
  const { evidenceDigest, ...unsigned } = parsed.data;
  const digest = createHash('sha256')
    .update('f276-owner-action-evidence-v1')
    .update('\0')
    .update(JSON.stringify(canonicalize(unsigned)))
    .digest('hex');
  return evidenceDigest === `sha256:${digest}` ? parsed.data.issuedAt : null;
}
