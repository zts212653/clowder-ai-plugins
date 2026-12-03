export function applyListIndent(
  style: { setProperty(name: string, value: string): void },
  item: { ilvl: number; indentLeft?: number | null; indentFirstLine?: number | null },
  level?: { indentLeft?: number; hanging?: number },
): void {
  style.setProperty('--li-level', String(item.ilvl));
  if (item.indentLeft == null && level?.indentLeft !== undefined) {
    style.setProperty('--li-left', `${level.indentLeft / 20}pt`);
  }
  if (!item.indentFirstLine && level?.hanging !== undefined) {
    style.setProperty('--li-hang', `${level.hanging / 20}pt`);
  }
}
