/**
 * The @ that reaches a cat on the host right now, by the host's own rule (cat-cafe
 * `buildCatMentionHandles`, used for routing, and the cat target resolver). 「问问」 writes it on the
 * composer's first line, so the owner's reply goes to the cat that asked.
 *
 * Every cat's `mentionPatterns` (lowercased) are handles; a cat's `@<id>` (lowercased) is one too, unless
 * a pattern already takes it or it is a reserved word. The gateway picks the cat's first pattern that no
 * other cat also lists (a shared one would not tell them apart), else its `@<id>` when that is a handle.
 * Null when the host cannot route to the cat: it is not in the list, or the roster marks it unavailable.
 * The co-creator's own patterns are not known here; cats' patterns never use them.
 */

export interface HandleCat {
  readonly id: string;
  readonly mentionPatterns?: readonly string[];
  /** The roster's `available`; undefined when the host gave none. */
  readonly available?: boolean;
}

/**
 * The host's group mentions (`@all`, `@all-<breed>`, `@全体…`, `@thread`, `@本帖`): never a cat's fallback
 * handle, and a cat's own pattern that is one would reach a group, so it is skipped like a shared one.
 */
const GROUP = /^@(?:all(?:-.+)?|全体.*|thread|本帖)$/u;

export function catHandle(catId: string, cats: Iterable<HandleCat>): string | null {
  const all = [...cats];
  const cat = all.find((c) => c.id === catId);
  if (!cat || cat.available === false) return null;
  const owners = new Map<string, Set<string>>();
  for (const c of all) {
    for (const pattern of c.mentionPatterns ?? []) {
      const handle = pattern.toLowerCase();
      owners.set(handle, (owners.get(handle) ?? new Set()).add(c.id));
    }
  }
  for (const pattern of cat.mentionPatterns ?? []) {
    const handle = pattern.toLowerCase();
    // The host matches handles where an @ stands; one written without it is never read as a route.
    if (handle.startsWith('@') && !GROUP.test(handle) && owners.get(handle)?.size === 1) return handle;
  }
  const fallback = `@${catId.toLowerCase()}`;
  if (fallback === '@__none__' || GROUP.test(fallback) || owners.has(fallback)) return null;
  return fallback;
}
