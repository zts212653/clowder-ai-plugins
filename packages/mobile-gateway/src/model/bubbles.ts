/**
 * A cat reply's final text as a run of bubbles for the lead presentation (protocol v1, `Message.bubbles`):
 * split at blank lines, but a fenced code block (blank lines inside it included) and a list (its items,
 * their continuation lines and the blank lines between them) each stay one bubble. Tables and quotes
 * contain no blank lines, so splitting at blank lines already keeps each of them whole.
 *
 * Only blank lines are cut, so joining the bubbles with one blank line gives the text back, apart from
 * runs of several blank lines between bubbles and blank lines at either end.
 */

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^\s*([-*+]|\d{1,9}[.)])(\s|$)/;
/** Indentation that makes a line after a blank line still part of the list item above it. */
const CONTINUATION_INDENT = 2;

const isBlank = (line: string) => line.trim() === '';
const indentOf = (line: string) => line.length - line.trimStart().length;

/** The fence a line opens, if any. A backtick fence's info string has no backticks (CommonMark 4.5), so ```code``` is inline code. */
function opensFence(line: string): string | null {
  const m = FENCE.exec(line);
  if (!m) return null;
  return m[1]![0] === '`' && m[2]!.includes('`') ? null : m[1]!;
}

function closesFence(line: string, open: string): boolean {
  const t = line.trim();
  return t.length >= open.length && t[0] === open[0] && [...t].every((c) => c === open[0]);
}

export function splitBubbles(text: string): string[] {
  const lines = text.split('\n');
  const bubbles: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let inList = false;

  const flush = () => {
    while (current.length && isBlank(current.at(-1)!)) current.pop();
    if (current.length) bubbles.push(current.join('\n'));
    current = [];
    inList = false;
  };
  const nextContent = (from: number): string | undefined => lines.slice(from).find((line) => !isBlank(line));

  lines.forEach((line, i) => {
    if (fence) {
      current.push(line);
      if (closesFence(line, fence)) fence = null;
      return;
    }
    if (isBlank(line)) {
      if (!current.length) return;
      const next = nextContent(i + 1);
      if (inList && next !== undefined && (LIST_ITEM.test(next) || indentOf(next) >= CONTINUATION_INDENT)) current.push(line);
      else flush();
      return;
    }
    const open = opensFence(line);
    if (open) fence = open;
    else if (LIST_ITEM.test(line)) inList = true;
    current.push(line);
  });
  flush();
  return bubbles;
}
