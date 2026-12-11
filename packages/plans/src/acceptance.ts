import { PlansError, type AcceptanceBy, type AcceptanceItem, type AcceptanceState } from './model.js';

export interface AcceptanceItemInput {
  readonly id?: string;
  readonly entry: string;
  readonly action: string;
  readonly result: string;
  readonly by: AcceptanceBy;
}

export interface AcceptanceCheckInput {
  readonly id: string;
  readonly state: AcceptanceState;
  readonly evidence?: readonly string[];
  readonly note?: string;
}

export interface AcceptanceActor {
  readonly id: string;
  readonly isOwner: boolean;
  readonly assignee?: string;
}

const OWNER_PASSED_GUARD = '已由机主通过的验收项只有机主能修改';

function isOwnerPassed(item: AcceptanceItem): boolean {
  return item.by === 'owner' && item.state === 'passed';
}

export function guardOwnerItems(
  current: readonly AcceptanceItem[] | undefined,
  next: readonly AcceptanceItem[] | undefined,
  isOwner: boolean,
): void {
  const nextById = new Map<string, AcceptanceItem>();
  for (const item of next ?? []) {
    if (nextById.has(item.id)) {
      throw new PlansError(400, `验收项编号重复：${item.id}`);
    }
    nextById.set(item.id, item);
  }
  if (isOwner || !current?.length) return;
  for (const prev of current) {
    if (!isOwnerPassed(prev)) continue;
    const after = nextById.get(prev.id);
    if (
      !after ||
      after.entry !== prev.entry ||
      after.action !== prev.action ||
      after.result !== prev.result ||
      after.by !== prev.by ||
      after.state !== prev.state
    ) {
      throw new PlansError(403, OWNER_PASSED_GUARD);
    }
  }
}

/**
 * Replace the acceptance checklist while preserving check outcomes on unchanged items.
 * Any edited criterion resets to `pending`.
 */
export function withAcceptance(
  current: readonly AcceptanceItem[] = [],
  inputs: readonly AcceptanceItemInput[],
  createId: () => string,
): { readonly items: AcceptanceItem[]; readonly changed: AcceptanceItem[] } {
  const seenIds = new Set<string>();
  const changed: AcceptanceItem[] = [];
  const items = inputs.map((input): AcceptanceItem => {
    const entry = input.entry.trim();
    const action = input.action.trim();
    const result = input.result.trim();
    if (!entry || !action || !result) {
      throw new PlansError(400, '每项验收都需要填写入口、动作与可观察结果');
    }
    if (input.id) {
      if (seenIds.has(input.id)) {
        throw new PlansError(400, `验收项编号重复：${input.id}`);
      }
      seenIds.add(input.id);
    }
    const before = input.id ? current.find((item) => item.id === input.id) : undefined;
    if (input.id && !before) {
      throw new PlansError(404, `没有这一项验收：${input.id}`);
    }
    const same =
      before !== undefined &&
      before.entry === entry &&
      before.action === action &&
      before.result === result &&
      before.by === input.by;
    if (same) return before;
    const updated: AcceptanceItem = {
      id: before?.id ?? createId(),
      entry,
      action,
      result,
      by: input.by,
      state: 'pending',
      ...(before?.evidence?.length ? { evidence: [...before.evidence] } : {}),
    };
    if (before) changed.push(updated);
    return updated;
  });
  return { items, changed };
}

/**
 * Record an acceptance check result with role separation:
 * - `owner` items can only be marked `passed` by the owner.
 * - `member` items cannot be self-approved by the current assignee (unless owner).
 * - `self` items can be checked by anyone working on the plan.
 */
export function checkAcceptance(
  items: readonly AcceptanceItem[],
  input: AcceptanceCheckInput,
  actor: AcceptanceActor,
  at = Date.now(),
): { readonly items: AcceptanceItem[]; readonly item: AcceptanceItem } {
  const before = items.find((item) => item.id === input.id);
  if (!before) {
    throw new PlansError(404, `没有这一项验收：${input.id}`);
  }
  if (input.state === 'passed' && before.by === 'owner' && !actor.isOwner) {
    throw new PlansError(403, '机主验的项只有机主能记为通过');
  }
  if (
    input.state === 'passed' &&
    before.by === 'member' &&
    !actor.isOwner &&
    actor.assignee &&
    actor.id === actor.assignee
  ) {
    throw new PlansError(403, '成员验的项需要由跟进成员以外的成员或机主复核');
  }
  if (!actor.isOwner && isOwnerPassed(before)) {
    throw new PlansError(403, OWNER_PASSED_GUARD);
  }
  const mergedEvidence = [
    ...new Set([
      ...(before.evidence ?? []),
      ...(input.evidence ?? []).map((item) => item.trim()).filter(Boolean),
    ]),
  ];
  const note = input.note?.trim();
  const nextItem: AcceptanceItem = {
    id: before.id,
    entry: before.entry,
    action: before.action,
    result: before.result,
    by: before.by,
    state: input.state,
    ...(mergedEvidence.length ? { evidence: mergedEvidence } : {}),
    ...(input.state === 'pending'
      ? {}
      : {
          checked: {
            by: actor.id,
            at,
            ...(note ? { note } : {}),
          },
        }),
  };
  return {
    items: items.map((item) => (item.id === nextItem.id ? nextItem : item)),
    item: nextItem,
  };
}

export function unmetAcceptance(items: readonly AcceptanceItem[] | undefined): AcceptanceItem[] {
  return (items ?? []).filter((item) => item.state !== 'passed');
}
