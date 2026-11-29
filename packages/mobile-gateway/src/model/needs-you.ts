/**
 * `GET /api/concierge/work/decisions?view=unified&includeUserMentions=true` items → home `needsYou`.
 * user_mention → `mention`; approval / judgment → `decision`; repair → `error`. Items that do not
 * point at a conversation are left out (every protocol item points at a conversation and a message).
 */

export interface UpstreamDecisionItem {
  readonly decisionRef?: string;
  readonly kind?: string;
  readonly summary?: string;
  readonly userMention?: {
    readonly threadId?: string;
    readonly threadTitle?: string;
    readonly handled?: boolean;
    readonly messageId?: string;
    readonly catId?: string;
    readonly content?: string;
    readonly timestamp?: number;
  };
  readonly choiceRequest?: {
    readonly requesterCatId?: string;
    readonly createdAt?: number;
    readonly title?: string;
    readonly questions?: ReadonlyArray<{ readonly options?: ReadonlyArray<{ readonly label?: string }> }>;
    readonly cardRef?: { readonly threadId?: string; readonly messageId?: string };
  };
  readonly runtimeInteraction?: {
    readonly requesterCatId?: string;
    readonly createdAt?: number;
    readonly title?: string;
    readonly cardRef?: { readonly threadId?: string; readonly messageId?: string };
  };
  readonly approval?: {
    readonly requesterCatId?: string;
    readonly summary?: string;
    readonly createdAt?: number;
    readonly navigation?: {
      readonly state?: string;
      readonly approvalCardRef?: { readonly threadId?: string; readonly messageId?: string };
      readonly originRef?: { readonly threadId?: string; readonly messageId?: string };
      readonly legacyThreadId?: string;
      readonly legacyMessageId?: string;
    };
  };
}

export interface NeedsYouRecord {
  readonly id: string;
  readonly kind: 'mention' | 'decision' | 'error';
  readonly conversationId: string;
  readonly conversationTitle: string | null;
  readonly catId: string | null;
  readonly summary: string;
  readonly messageId: string;
  readonly at: number;
  readonly choices: ReadonlyArray<{ id: string; label: string }> | null;
}

const SUMMARY_MAX = 120;

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX - 1)}…` : line;
}

function pointer(item: UpstreamDecisionItem): { threadId: string; messageId: string } | null {
  const candidates = [
    item.choiceRequest?.cardRef,
    item.runtimeInteraction?.cardRef,
    item.approval?.navigation?.approvalCardRef,
    item.approval?.navigation?.originRef,
    item.approval?.navigation
      ? { threadId: item.approval.navigation.legacyThreadId, messageId: item.approval.navigation.legacyMessageId }
      : undefined,
  ];
  for (const ref of candidates) if (ref?.threadId && ref.messageId) return { threadId: ref.threadId, messageId: ref.messageId };
  return null;
}

export function mapNeedsYou(items: readonly UpstreamDecisionItem[]): NeedsYouRecord[] {
  const out: NeedsYouRecord[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let record: NeedsYouRecord | null = null;
    if (item.kind === 'user_mention') {
      const m = item.userMention;
      if (!m || m.handled || !m.threadId || !m.messageId) continue;
      record = {
        id: `mention:${m.messageId}`,
        kind: 'mention',
        conversationId: m.threadId,
        conversationTitle: m.threadTitle && m.threadTitle !== m.threadId ? m.threadTitle : null,
        catId: m.catId ?? null,
        summary: oneLine(m.content ?? item.summary ?? ''),
        messageId: m.messageId,
        at: m.timestamp ?? 0,
        choices: null,
      };
    } else if (item.kind === 'approval' || item.kind === 'judgment' || item.kind === 'repair') {
      const at = pointer(item);
      if (!at || !item.decisionRef) continue;
      const options = item.choiceRequest?.questions?.[0]?.options ?? [];
      const choices = options.flatMap((o) => (o.label ? [{ id: o.label, label: o.label }] : []));
      record = {
        id: `decision:${item.decisionRef}`,
        kind: item.kind === 'repair' ? 'error' : 'decision',
        conversationId: at.threadId,
        conversationTitle: null,
        catId: item.choiceRequest?.requesterCatId ?? item.runtimeInteraction?.requesterCatId ?? item.approval?.requesterCatId ?? null,
        summary: oneLine(item.summary ?? item.approval?.summary ?? item.choiceRequest?.title ?? ''),
        messageId: at.messageId,
        at: item.choiceRequest?.createdAt ?? item.runtimeInteraction?.createdAt ?? item.approval?.createdAt ?? 0,
        choices: choices.length ? choices : null,
      };
    }
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    out.push(record);
  }
  return out.sort((a, b) => b.at - a.at);
}
