/**
 * Two of the owner's ordinary Cat Café thread labels mean something to the phone (protocol v1, "What the
 * app shows"). The web's thread menu, the cats (`cat_cafe_set_thread_metadata`) and the phone all switch
 * the same marks. Titles are only names: nothing in the gateway reads tags in titles.
 *
 * - 「首页」 (HOME_LABEL_NAME): the conversation is pinned to home; it never folds, whatever its rank.
 *   The phone switches it through the host, which creates the label on the first pin when there is none.
 * - 「指挥」 (LEAD_LABEL_NAME): a lead conversation, shown in the lead presentation. The gateway never
 *   creates or switches it.
 *
 * Each is every label carrying that name now, looked up again on every labels read (see LabelKeeper),
 * the same rule as the host's own home projection: the web lets the owner make two labels with one
 * name, and a thread carrying any of them counts. Renaming a label takes its meaning away, and a new
 * label given the name takes it over.
 */

export const HOME_LABEL_NAME = '首页';
/** Color the host gives 「首页」 when a pin creates it (`#RRGGBB` only). */
export const HOME_LABEL_COLOR = '#E8A33D';
export const LEAD_LABEL_NAME = '「指挥」';
export const GENERAL_LABEL_NAME = '「总」';
/** Color the host gives 「总」 when picking the general conversation creates it (`#RRGGBB` only). */
export const GENERAL_LABEL_COLOR = '#B05F45';

/** One entry of `GET /api/labels` (cat-cafe revision 04099914), the fields the gateway reads. */
export interface OwnerLabel {
  readonly id: string;
  readonly name?: string;
}

/** Every label whose name (trimmed) is `name`, in the owner's order; empty when there is none. */
export function labelIdsNamed(labels: readonly OwnerLabel[], name: string): string[] {
  return labels.filter((l) => typeof l?.id === 'string' && typeof l.name === 'string' && l.name.trim() === name).map((l) => l.id);
}
