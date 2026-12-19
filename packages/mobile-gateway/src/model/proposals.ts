/**
 * Pure mapping between upstream F128 thread-proposal cards / records and protocol `CardResolution`.
 *
 * Thread proposal cards stay immutable in message history (so their `actions` array keeps
 * `propose:approve` / `propose:reject` forever). Live decision truth lives on the host's proposal
 * record (`GET /api/proposals/:proposalId` and the `proposal_updated` socket event).
 */

import type { UpstreamMessage } from './messages.js';
import type { CardResolution } from './protocol.js';

export interface UpstreamProposal {
  readonly proposalId: string;
  readonly status: string;
  readonly title?: string;
  readonly sourceThreadId?: string;
  readonly cardMessageId?: string;
  readonly createdThreadId?: string;
  readonly approvedAt?: number;
  readonly rejectedAt?: number;
  readonly rejectionReason?: string;
  readonly withdrawnAt?: number;
  readonly expiredAt?: number;
  readonly supersededByProposalId?: string;
}

export type ProposalResolutionLookup = (proposalId: string) => CardResolution | undefined;

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['approved', 'rejected', 'withdrawn', 'expired']);
const PROPOSAL_ACTIONS: ReadonlySet<string> = new Set(['propose:approve', 'propose:reject']);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** True when this proposal record can no longer change (safe to cache without re-fetching). */
export function isTerminalProposal(proposal: UpstreamProposal): boolean {
  return Boolean(nonEmptyString(proposal.supersededByProposalId)) || TERMINAL_STATUSES.has(proposal.status);
}

/** Extracts the canonical F128 proposalId from a raw upstream rich card block, if any. */
export function extractProposalId(rawBlock: unknown): string | null {
  if (!rawBlock || typeof rawBlock !== 'object') return null;
  const b = rawBlock as Record<string, unknown>;
  const kind = nonEmptyString(b.kind) ?? nonEmptyString(b.type);
  if (kind !== 'card') return null;

  const meta = b.meta as { approval?: { producerId?: unknown; canonicalProposalId?: unknown } } | undefined;
  const canonicalId = nonEmptyString(meta?.approval?.canonicalProposalId);
  if (canonicalId && (meta?.approval?.producerId === 'F128' || canonicalId.startsWith('proposal_'))) {
    return canonicalId;
  }

  if (Array.isArray(b.actions)) {
    for (const rawAction of b.actions) {
      if (!rawAction || typeof rawAction !== 'object') continue;
      const a = rawAction as { action?: unknown; payload?: { proposalId?: unknown } };
      if (typeof a.action === 'string' && PROPOSAL_ACTIONS.has(a.action)) {
        const id = nonEmptyString(a.payload?.proposalId);
        if (id) return id;
      }
    }
  }
  return null;
}

/** All distinct F128 proposal ids carried by rich card blocks inside `message`. */
export function extractProposalIdsFromMessage(message: Pick<UpstreamMessage, 'extra'>): string[] {
  const rich = message.extra?.rich as { blocks?: unknown } | undefined;
  if (!rich || !Array.isArray(rich.blocks)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rich.blocks) {
    const id = extractProposalId(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Parses an untrusted host response or socket payload into an `UpstreamProposal`. */
export function parseUpstreamProposal(raw: unknown): UpstreamProposal | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const proposalId = nonEmptyString(r.proposalId);
  const status = nonEmptyString(r.status);
  if (!proposalId || !status) return null;
  return {
    proposalId,
    status,
    ...(nonEmptyString(r.title) ? { title: nonEmptyString(r.title) } : {}),
    ...(nonEmptyString(r.sourceThreadId) ? { sourceThreadId: nonEmptyString(r.sourceThreadId) } : {}),
    ...(nonEmptyString(r.cardMessageId) ? { cardMessageId: nonEmptyString(r.cardMessageId) } : {}),
    ...(nonEmptyString(r.createdThreadId) ? { createdThreadId: nonEmptyString(r.createdThreadId) } : {}),
    ...(typeof r.approvedAt === 'number' && Number.isFinite(r.approvedAt) ? { approvedAt: r.approvedAt } : {}),
    ...(typeof r.rejectedAt === 'number' && Number.isFinite(r.rejectedAt) ? { rejectedAt: r.rejectedAt } : {}),
    ...(nonEmptyString(r.rejectionReason) ? { rejectionReason: nonEmptyString(r.rejectionReason) } : {}),
    ...(typeof r.withdrawnAt === 'number' && Number.isFinite(r.withdrawnAt) ? { withdrawnAt: r.withdrawnAt } : {}),
    ...(typeof r.expiredAt === 'number' && Number.isFinite(r.expiredAt) ? { expiredAt: r.expiredAt } : {}),
    ...(nonEmptyString(r.supersededByProposalId) ? { supersededByProposalId: nonEmptyString(r.supersededByProposalId) } : {}),
  };
}

/**
 * Translates a host proposal record into a protocol `CardResolution`.
 * Only a confirmed `pending` proposal returns `null` (retaining original action labels);
 * in-flight (`approving`) or unrecognized states map to `{ status: 'unknown' }` without actions.
 */
export function toCardResolution(
  proposal: UpstreamProposal,
  resolveThreadTitle: (threadId: string) => string | undefined = () => undefined,
): CardResolution | null {
  if (nonEmptyString(proposal.supersededByProposalId)) {
    const decidedAt = proposal.withdrawnAt ?? proposal.rejectedAt ?? proposal.approvedAt;
    return { status: 'superseded', ...(decidedAt ? { decidedAt } : {}) };
  }
  switch (proposal.status) {
    case 'approved': {
      const threadId = nonEmptyString(proposal.createdThreadId);
      const threadTitle = threadId ? (resolveThreadTitle(threadId) ?? nonEmptyString(proposal.title)) : undefined;
      return {
        status: 'approved',
        ...(threadId ? { threadId } : {}),
        ...(threadTitle ? { threadTitle } : {}),
        ...(proposal.approvedAt ? { decidedAt: proposal.approvedAt } : {}),
      };
    }
    case 'rejected': {
      const reason = nonEmptyString(proposal.rejectionReason);
      return {
        status: 'rejected',
        ...(reason ? { reason } : {}),
        ...(proposal.rejectedAt ? { decidedAt: proposal.rejectedAt } : {}),
      };
    }
    case 'withdrawn':
      return {
        status: 'withdrawn',
        ...(proposal.withdrawnAt ? { decidedAt: proposal.withdrawnAt } : {}),
      };
    case 'expired':
      return {
        status: 'expired',
        ...(proposal.expiredAt ? { decidedAt: proposal.expiredAt } : {}),
      };
    case 'pending':
      return null;
    default:
      return { status: 'unknown' };
  }
}
