/**
 * Two of the owner's ordinary Cat Café thread labels mean something to the phone (protocol v1, "What the
 * app shows"). The web's thread menu, the cats (`cat_cafe_set_thread_metadata`) and the phone all switch
 * the same marks. Titles are only names: nothing in the gateway reads tags in titles.
 *
 * - 「首页」 (HOME_LABEL_NAME): the conversation is pinned to home; it never folds, whatever its rank.
 *   The phone switches it, and the first pin creates the label when the owner has none.
 * - 「指挥」 (LEAD_LABEL_NAME): a lead conversation, shown in the lead presentation. The gateway never
 *   creates or switches it.
 *
 * Each label is found by name once and then remembered by id (see LabelKeeper), so renaming it later
 * keeps the same meaning.
 */

export const HOME_LABEL_NAME = '首页';
/** Color used when the gateway creates the home label (the host accepts `#RRGGBB` only). */
export const HOME_LABEL_COLOR = '#E8A33D';
export const LEAD_LABEL_NAME = '指挥';

/** One entry of `GET /api/labels` (cat-cafe revision 04099914), the fields the gateway reads. */
export interface OwnerLabel {
  readonly id: string;
  readonly name?: string;
}

/** The remembered id while that label still exists; else the first label with this name (trimmed); else null. */
export function resolveLabelId(labels: readonly OwnerLabel[], name: string, remembered: string | null): string | null {
  if (remembered && labels.some((l) => l?.id === remembered)) return remembered;
  const named = labels.find((l) => typeof l?.id === 'string' && typeof l.name === 'string' && l.name.trim() === name);
  return named?.id ?? null;
}

/**
 * A thread's label set with one label added or removed. The API replaces the set as a whole, so every
 * other id stays, in its order; the label is appended when it was missing.
 */
export function withLabel(labels: readonly string[], labelId: string, on: boolean): string[] {
  const rest = labels.filter((id) => id !== labelId);
  if (!on) return rest;
  return labels.includes(labelId) ? [...labels] : [...labels, labelId];
}
