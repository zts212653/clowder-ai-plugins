import { z } from 'zod';
import type { SuperagentHost } from './runtime.js';

export const policyActions = [
  'wake_stalled_owner', 'post_status_nudge', 'mark_card_blocked', 'escalate_to_board',
  'failover_owner_cat', 'pause_thread_wip', 'close_stale_tracking', 'promote_priority',
  'desktop_installer_cua', 'host_registry_write', 'delete_persistent_storage',
  'direct_main_branch_commit', 'self_review_merge', 'untracked_host_refactor_pr',
  'reply', 'route_work', 'snooze',
] as const;
const actionSchema = z.enum(policyActions);
type Action = z.infer<typeof actionSchema>;
const lockedDenyActions: readonly Action[] = [
  'desktop_installer_cua', 'host_registry_write', 'delete_persistent_storage',
  'direct_main_branch_commit', 'self_review_merge', 'untracked_host_refactor_pr',
];
const projectionActions: readonly Action[] = ['mark_card_blocked', 'escalate_to_board', 'close_stale_tracking'];
const safeAutoActions: readonly Action[] = [...projectionActions, 'reply', 'post_status_nudge', 'snooze'];
const localActions: readonly Action[] = [...projectionActions, 'snooze'];
const decision = z.enum(['auto', 'confirm', 'deny']);
const positiveMinutes = z.number().int().min(1).max(10_080);
const threadId = z.string().min(1).max(500);

export const policySchema = z
  .object({
    schemaVersion: z.literal(2),
    mode: z.enum(['observe', 'assist', 'auto', 'paused']),
    wipLimit: z.number().int().min(2).max(20),
    cooldownMinutes: z.number().int().min(0).max(1_440),
    dailyMaxCoordinatorWakes: z.number().int().min(0).max(1_000),
    stallThresholdMinutes: z.object({ P0: positiveMinutes, P1: positiveMinutes, P2: positiveMinutes, P3: positiveMinutes }).strict(),
    sessionRules: z.record(threadId, z.object({
      threadId,
      mode: z.enum(['managed', 'observe', 'muted']),
      stallThresholdOverrideMinutes: positiveMinutes.optional(),
      autoApproveActions: z.array(actionSchema).max(policyActions.length).optional(),
    }).strict()),
    actionPolicy: z.object({
      actionAuthorizationMap: z.record(actionSchema, decision),
      lockedDenyActions: z.array(actionSchema).max(policyActions.length),
    }).strict(),
  })
  .strict()
  .superRefine((policy, context) => {
    const authorization = policy.actionPolicy.actionAuthorizationMap;
    const invalidLock = lockedDenyActions.some((action) => authorization[action] !== 'deny');
    const invalidAuto = policyActions.some((action) => authorization[action] === 'auto' && !safeAutoActions.includes(action));
    if (invalidLock || invalidAuto) {
      context.addIssue({ code: 'custom', path: ['actionPolicy'], message: '硬禁止动作不能放开，高风险动作不能自动执行。' });
    }
    for (const [id, rule] of Object.entries(policy.sessionRules)) {
      if (id !== rule.threadId || rule.autoApproveActions?.some((action) => !safeAutoActions.includes(action))) {
        context.addIssue({ code: 'custom', path: ['sessionRules', id], message: '会话规则必须绑定原会话，且仅允许低风险动作自动执行。' });
      }
    }
  });

export type WatchdogPolicy = z.infer<typeof policySchema>;
export type PolicySnapshot = { policy: WatchdogPolicy; revision: number | null };
const defaults = policySchema.parse({
  schemaVersion: 2, mode: 'assist', wipLimit: 10, cooldownMinutes: 15, dailyMaxCoordinatorWakes: 80,
  stallThresholdMinutes: { P0: 30, P1: 60, P2: 90, P3: 180 },
  sessionRules: {},
  actionPolicy: {
    actionAuthorizationMap: Object.fromEntries(policyActions.map((action) => [
      action, lockedDenyActions.includes(action) ? 'deny' : projectionActions.includes(action) ? 'auto' : 'confirm',
    ])),
    lockedDenyActions,
  },
});

export async function readPolicy(host: SuperagentHost): Promise<PolicySnapshot> {
  const entry = await host.storage.get('watchdog:policy');
  return { policy: entry ? policySchema.parse(entry.value) : structuredClone(defaults), revision: entry?.revision ?? null };
}

export async function savePolicy(
  host: SuperagentHost,
  input: { policy: WatchdogPolicy; expectedRevision: number | null },
  assertCurrent: () => void | Promise<void>,
): Promise<PolicySnapshot> {
  const policy = policySchema.parse({
    ...input.policy,
    actionPolicy: { ...input.policy.actionPolicy, lockedDenyActions },
  });
  await assertCurrent();
  const saved = await host.storage.compareAndSet('watchdog:policy', input.expectedRevision, policy);
  if (!saved.applied || saved.revision === undefined) throw new Error('策略已经更新，请刷新后再保存。');
  return { policy, revision: saved.revision };
}

export function supervisionFor(policy: WatchdogPolicy, id: string) {
  return (Object.hasOwn(policy.sessionRules, id) ? policy.sessionRules[id]?.mode : undefined) ?? 'managed';
}

export function supervisionThreshold(policy: WatchdogPolicy, id: string) {
  return (Object.hasOwn(policy.sessionRules, id) ? policy.sessionRules[id]?.stallThresholdOverrideMinutes : undefined) ??
    policy.stallThresholdMinutes.P2;
}

export function followsEvents(policy: WatchdogPolicy, id: string) {
  return (policy.mode === 'assist' || policy.mode === 'auto') && supervisionFor(policy, id) === 'managed';
}

export function proposalAction(kind: 'route_work' | 'nudge' | 'snooze' | 'wake_member' | 'reply'): Action {
  if (kind === 'nudge') return 'post_status_nudge';
  if (kind === 'wake_member') return 'wake_stalled_owner';
  return kind;
}

export function authorizationFor(policy: WatchdogPolicy, action: Action, id?: string) {
  const configured = policy.actionPolicy.actionAuthorizationMap[action];
  if (lockedDenyActions.includes(action) || configured === 'deny') return 'deny';
  if (!localActions.includes(action) &&
      (policy.mode === 'observe' || policy.mode === 'paused' || (id && supervisionFor(policy, id) !== 'managed'))) return 'deny';
  const rule = id && Object.hasOwn(policy.sessionRules, id) ? policy.sessionRules[id] : undefined;
  const wantsAuto = configured === 'auto' || rule?.autoApproveActions?.includes(action);
  if (wantsAuto && safeAutoActions.includes(action) && (policy.mode === 'auto' || projectionActions.includes(action))) return 'auto';
  return 'confirm';
}

export function authorizeAction(
  policy: WatchdogPolicy,
  input: { action: Action; threadId?: string; confirmed: boolean },
) {
  const authorization = authorizationFor(policy, input.action, input.threadId);
  if (authorization === 'deny') throw new Error('当前策略禁止此动作。');
  if (authorization === 'confirm' && !input.confirmed) throw new Error('此动作需要主理人确认。');
  return authorization;
}

export function routingAllowed(
  snapshot: PolicySnapshot,
  input: { threadId: string; confirmed: boolean; ownerMessage: boolean },
) {
  const authorization = authorizationFor(snapshot.policy, 'route_work', input.threadId);
  if (authorization === 'deny') return false;
  // Older installations already explicitly enabled managing source messages.
  return input.confirmed || (snapshot.revision === null && input.ownerMessage);
}

const wakeSchema = z.object({
  reservedAt: z.number(),
  card: z.string().optional(),
  coordinatorThreadId: z.string().optional(),
  messageId: z.string().optional(),
});
const wakesSchema = z.record(z.string(), wakeSchema);
const utcDay = (at: number) => Math.floor(at / 86_400_000);

export async function reserveWake(
  host: SuperagentHost,
  policy: WatchdogPolicy,
  input: { id: string; card?: string; coordinatorThreadId?: string; automatic: boolean },
  now = Date.now(),
): Promise<{ allowed: true } | { allowed: false; reason: 'daily_limit' | 'cooldown' }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await host.storage.get('watchdog:wakes');
    const stored = wakesSchema.parse(row?.value ?? {});
    const existing = Object.hasOwn(stored, input.id) ? stored[input.id] : undefined;
    if (existing && (existing.card !== input.card || existing.coordinatorThreadId !== input.coordinatorThreadId)) {
      throw new Error('唤醒回执与原请求范围不一致。');
    }
    if (existing?.messageId) return { allowed: true };
    const entries = Object.entries(stored).filter(([, item]) => now - item.reservedAt < 86_400_000);
    if (input.coordinatorThreadId) {
      const day = entries.filter(([, item]) => item.coordinatorThreadId === input.coordinatorThreadId &&
        utcDay(item.reservedAt) === utcDay(now));
      const reservedPosition = day.findIndex(([id]) => id === input.id);
      if ((reservedPosition < 0 ? day.length : reservedPosition) >= policy.dailyMaxCoordinatorWakes) {
        return { allowed: false, reason: 'daily_limit' };
      }
      if (reservedPosition >= 0) return { allowed: true };
    }
    if (existing && !input.coordinatorThreadId) return { allowed: true };
    if (input.automatic && input.card && entries.some(([id, item]) => id !== input.id && item.card === input.card &&
      now - item.reservedAt < policy.cooldownMinutes * 60_000)) return { allowed: false, reason: 'cooldown' };
    const updated = {
      ...Object.fromEntries(entries),
      [input.id]: { reservedAt: now, ...(input.card ? { card: input.card } : {}),
        ...(input.coordinatorThreadId ? { coordinatorThreadId: input.coordinatorThreadId } : {}) },
    };
    const change = await host.storage.compareAndSet('watchdog:wakes', row?.revision ?? null, updated);
    if (change.applied) return { allowed: true };
  }
  throw new Error('唤醒账目正在更新，稍后重试。');
}

export async function completeWake(host: SuperagentHost, id: string, messageId: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await host.storage.get('watchdog:wakes');
    const entries = wakesSchema.parse(row?.value ?? {});
    const wake = Object.hasOwn(entries, id) ? entries[id] : undefined;
    if (!wake || wake.messageId === messageId) return;
    if (wake.messageId) throw new Error('唤醒回执与原请求不一致。');
    const result = await host.storage.compareAndSet('watchdog:wakes', row?.revision ?? null, {
      ...entries, [id]: { ...wake, messageId },
    });
    if (result.applied) return;
  }
  throw new Error('唤醒回执正在更新，稍后重试。');
}
