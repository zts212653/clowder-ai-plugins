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
 * Each is every label carrying that name now, looked up again on every labels read (see LabelKeeper),
 * the same rule as the host's own home projection: the web lets the owner make two labels with one
 * name, and a thread carrying any of them counts. Renaming a label takes its meaning away, and a new
 * label given the name takes it over.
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

/** Every label whose name (trimmed) is `name`, in the owner's order; empty when there is none. */
export function labelIdsNamed(labels: readonly OwnerLabel[], name: string): string[] {
  return labels.filter((l) => typeof l?.id === 'string' && typeof l.name === 'string' && l.name.trim() === name).map((l) => l.id);
}

/**
 * A thread's label set pinned to home or not, given every 「首页」 label (`homeIds`, the owner's order).
 * The API replaces the set as a whole, so every other id stays, in its order. Pinning a thread that
 * carries any of them changes nothing; otherwise the first is appended. Unpinning removes all of them.
 */
export function withHomePin(labels: readonly string[], homeIds: readonly string[], on: boolean): string[] {
  const home = new Set(homeIds);
  if (!on) return labels.filter((id) => !home.has(id));
  return labels.some((id) => home.has(id)) || !homeIds.length ? [...labels] : [...labels, homeIds[0]!];
}
