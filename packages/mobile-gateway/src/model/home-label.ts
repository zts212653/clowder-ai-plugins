/**
 * Home is one ordinary Cat Café thread label (protocol v1, "What the app shows"): a conversation is a
 * lead conversation exactly when it carries the owner's label named HOME_LABEL_NAME. The web's thread
 * menu, the cats (`cat_cafe_set_thread_metadata`) and the phone all switch the same mark. Titles are
 * only names: nothing here or elsewhere in the gateway reads tags in titles.
 *
 * The label is found by name once and then remembered by id (see HomeLabelKeeper), so renaming it
 * later keeps the same conversations on home.
 */

export const HOME_LABEL_NAME = '首页';
/** Color used when the gateway creates the label (the host accepts `#RRGGBB` only). */
export const HOME_LABEL_COLOR = '#E8A33D';

/** One entry of `GET /api/labels` (cat-cafe revision 04099914), the fields the gateway reads. */
export interface OwnerLabel {
  readonly id: string;
  readonly name?: string;
}

/** The remembered id while that label still exists; else the label named 「首页」; else null (home is empty). */
export function resolveHomeLabelId(labels: readonly OwnerLabel[], remembered: string | null): string | null {
  if (remembered && labels.some((l) => l?.id === remembered)) return remembered;
  const named = labels.find((l) => typeof l?.id === 'string' && typeof l.name === 'string' && l.name.trim() === HOME_LABEL_NAME);
  return named?.id ?? null;
}

/**
 * A thread's label set with the home label added or removed. The API replaces the set as a whole, so
 * every other id stays, in its order; the home label is appended when it was missing.
 */
export function withHomeLabel(labels: readonly string[], homeLabelId: string, onHome: boolean): string[] {
  const rest = labels.filter((id) => id !== homeLabelId);
  if (!onHome) return rest;
  return labels.includes(homeLabelId) ? [...labels] : [...labels, homeLabelId];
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
