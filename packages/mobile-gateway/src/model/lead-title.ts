/**
 * Lead conversations: a conversation leads a matter when its title carries one of the lead tags.
 *
 * LEAD_TITLE_TAGS is the single home of the list (protocol v1, "What the app shows"); the host is
 * meant to load its lead duty notes from this same list rather than keep its own.
 *
 * Every tag uses the boundary of the Cat Café host's `COMMAND_THREAD_TITLE_TAG` (revision 04099914,
 * packages/api/src/domains/cats/services/agents/routing/navigation-context.ts):
 * `/(?<!\p{Script=Han})「指挥」/u` — the tag counts at the start of the title, after a space or after
 * another 「…」 tag, but not inside a sentence (a Han character right before it).
 * The host's `isCommandThreadTitle` itself stays 「指挥」-only and must not be changed to this list.
 */
export const LEAD_TITLE_TAGS = ['指挥', '学习'] as const;

const LEAD_TAG_PATTERNS: readonly RegExp[] = LEAD_TITLE_TAGS.map((tag) => new RegExp(`(?<!\\p{Script=Han})「${tag}」`, 'u'));

export function isLeadTitle(title: string | null | undefined): boolean {
  return typeof title === 'string' && LEAD_TAG_PATTERNS.some((pattern) => pattern.test(title));
}

const SHORT_FALLBACK_CHARS = 8;

/** Short name for the home composer button: the first 「…」 tag that is not 「指挥」, else the title's first 8 characters. */
export function leadShortName(title: string | null | undefined): string {
  const t = (title ?? '').trim();
  for (const match of t.matchAll(/「([^」]+)」/gu)) {
    const tag = match[1]!.trim();
    if (tag && tag !== '指挥') return tag;
  }
  return [...t].slice(0, SHORT_FALLBACK_CHARS).join('');
}
