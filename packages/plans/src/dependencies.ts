import type { Plan } from './model.js';

const PLAN_ID_PATTERN = /\bplan_[a-z0-9]{6,32}\b/g;

/** Extract unique referenced plan IDs in order of first appearance. */
export function planRefs(text: string | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const match of text.matchAll(PLAN_ID_PATTERN)) {
    const id = match[0];
    if (!seen.has(id)) {
      seen.add(id);
      refs.push(id);
    }
  }
  return refs;
}

/**
 * Replace plan-ID references inside `dependencies` with `prerequisites`,
 * while keeping any free-form non-plan prose intact.
 */
export function withPrerequisites(
  dependencies: string | undefined,
  prerequisites: readonly string[],
): string | undefined {
  const unique = [...new Set(prerequisites.map((id) => id.trim()).filter(Boolean))];
  const cleanedProse = (dependencies ?? '')
    .replace(PLAN_ID_PATTERN, ' ')
    .replace(/[，,;；、\s]+/g, ' ')
    .trim();
  const parts = [...unique, ...(cleanedProse ? [cleanedProse] : [])];
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/**
 * Follow prerequisite edges starting from `from` until `to` is reached.
 * Returns the shortest cycle/dependency path when reachable, or undefined.
 */
export function prerequisitePath(
  plans: ReadonlyMap<string, Plan>,
  from: string,
  to: string,
): string[] | undefined {
  const previous = new Map<string, string | undefined>([[from, undefined]]);
  const queue: string[] = [from];
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!;
    if (id === to) {
      const path: string[] = [];
      let cursor: string | undefined = id;
      while (cursor !== undefined) {
        path.push(cursor);
        cursor = previous.get(cursor);
      }
      return path.reverse();
    }
    const current = plans.get(id);
    if (!current) continue;
    for (const needed of planRefs(current.dependencies)) {
      if (previous.has(needed)) continue;
      previous.set(needed, id);
      queue.push(needed);
    }
  }
  return undefined;
}

/** Return prerequisite IDs that exist in `plans` and are not yet `done`. */
export function unmetPrerequisites(plan: Plan, plans: ReadonlyMap<string, Plan>): string[] {
  const missing: string[] = [];
  for (const refId of planRefs(plan.dependencies)) {
    const target = plans.get(refId);
    if (!target || target.state !== 'done') {
      missing.push(refId);
    }
  }
  return missing;
}
