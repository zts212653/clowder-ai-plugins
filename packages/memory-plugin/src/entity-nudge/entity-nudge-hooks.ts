import { createHash, randomUUID } from 'node:crypto';

import type { TurnInitResult } from '@clowder-ai/plugin-contract';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';

import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { EntityNudgeBuilder, type NudgePayload } from './EntityNudgeBuilder.js';
import { EntityNudgeEventStore } from './EntityNudgeEventStore.js';
import { formatNudges } from './format-nudges.js';
import { InputEntityDetector } from './InputEntityDetector.js';

const id = z.string().min(1);
const scope = z.object({ ownerUserId: id, catId: id, threadId: id, invocationId: id });
const initSchema = scope.extend({
  triggerMessage: z.object({ id, text: z.string(), origin: z.enum(['human', 'cat', 'connector']) }),
  presentationBudget: z.object({ maxChars: z.number().int().nonnegative(), maxFragments: z.number().int().nonnegative() }),
  turnSignals: z.object({
    lifecycleValidation: z.object({
      fragments: z.object({ id, presentationKey: id.optional(), opaqueRefs: id.array() }).array(),
    }).optional(),
  }).passthrough().optional(),
});
const endedSchema = scope.extend({
  userMessageRef: id,
  deliveredReceipts: z.object({ hookId: id, opaqueRef: id }).array().optional(),
});
type HookCaller = PluginActionContext & { signal?: AbortSignal };
type Scope = z.infer<typeof scope>;
type NudgeFragment = TurnInitResult['fragments'][number];
const COOLDOWN_MS = 24 * 60 * 60 * 1_000;
const MAX_PENDING_TURNS = 512;

interface PendingNudge {
  nudge: NudgePayload;
  docRevision?: string;
}

interface PendingTurn {
  triggerId: string;
  opaqueRef: string;
  fragment?: NudgeFragment;
  nudges: PendingNudge[];
  suppressed: Array<{ nudge: NudgePayload; reason: 'recurrence_caught' | 'context_suppressed' }>;
}

export function createEntityNudgeHooks(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
) {
  const { db } = storage;
  const registry = new EntityRegistryStore(db);
  const detector = new InputEntityDetector(db);
  const builder = new EntityNudgeBuilder();
  const pending = new Map<string, PendingTurn>();
  let writer: EntityNudgeEventStore | undefined;
  const key = (input: Scope) => JSON.stringify([input.ownerUserId, input.threadId, input.catId, input.invocationId]);
  const authorised = async (input: Scope, triggerId: string, caller?: HookCaller) => {
    if (!caller || caller.signal?.aborted || input.catId !== caller.catId || input.threadId !== caller.threadId ||
      input.ownerUserId !== caller.userId || input.invocationId !== caller.invocationId) return false;
    const authority = await source.caller();
    return authority.viewer.type === 'cat' && authority.viewer.catId === input.catId && authority.userId === input.ownerUserId &&
      authority.threadId === input.threadId && authority.invocationId === input.invocationId && authority.triggerMessageId === triggerId;
  };
  const docRevision = (nudge: NudgePayload) => {
    const row = db.prepare<[string, string], {
      status: string; updated_at: string; source_path: string | null; source_hash: string | null; source: string;
    }>(`
      SELECT d.status, d.updated_at, d.source_path, d.source_hash, a.source
      FROM evidence_docs d JOIN doc_aliases a ON a.doc_anchor = d.anchor
      WHERE d.anchor = ? AND a.alias = ? AND d.status NOT IN ('invalidated', 'retired', 'superseded')
    `).get(nudge.docAnchor!, nudge.matchedAlias);
    return row ? JSON.stringify(row) : undefined;
  };
  const current = ({ nudge, docRevision: expected }: PendingNudge, owner: string) => nudge.entityId
    ? !!nudge.sourceRevision && registry.isCurrentVisibleRevision(nudge.entityId, nudge.sourceRevision, owner)
    : expected !== undefined && docRevision(nudge) === expected;
  const visibleTurn = (turn: PendingTurn | undefined): TurnInitResult =>
    turn?.fragment ? { fragments: [turn.fragment], receipts: [{ hookId: turn.fragment.id, opaqueRef: turn.opaqueRef }] } : { fragments: [] };
  return {
    close() {
      pending.clear();
    },
    async init(value: unknown, caller?: HookCaller): Promise<TurnInitResult> {
      const parsed = initSchema.safeParse(value);
      if (!parsed.success) return { fragments: [] };
      const input = parsed.data;
      const trigger = input.triggerMessage;
      if (trigger.origin !== 'human' || !(await authorised(input, trigger.id, caller))) return { fragments: [] };
      caller?.signal?.throwIfAborted();
      const invocationKey = key(input);
      const previous = pending.get(invocationKey);
      const validation = input.turnSignals?.lifecycleValidation;
      if (validation) {
        const fragment = previous?.fragment;
        const exists = fragment && validation.fragments.some((entry) => entry.id === fragment.id &&
          entry.presentationKey === fragment.presentationKey && entry.opaqueRefs.includes(previous.opaqueRef));
        return exists && previous.nudges.every((candidate) => current(candidate, input.ownerUserId))
          ? visibleTurn(previous)
          : { fragments: [] };
      }
      if (previous) return previous.nudges.every((candidate) => current(candidate, input.ownerUserId))
        ? visibleTurn(previous) : { fragments: [] };
      if (pending.size >= MAX_PENDING_TURNS || input.presentationBudget.maxFragments === 0) return { fragments: [] };

      const candidates = builder.build(detector.detect(trigger.text, {
        ownerUserId: input.ownerUserId,
        threadId: input.threadId,
        maxResults: 9,
      }));
      const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entity_nudge_events'").get();
      const lastRendered = tableExists ? db.prepare<[string, string, string], { renderedAt: number | null }>(`
        SELECT MAX(rendered_at) AS renderedAt FROM entity_nudge_events
        WHERE entity_id = ? AND thread_id = ? AND cat_id = ?
          AND outcome NOT IN ('context_suppressed', 'recurrence_caught', 'no_story_coordinate')
      `) : undefined;
      const accepted: PendingNudge[] = [];
      const suppressed: PendingTurn['suppressed'] = [];
      const now = Date.now();
      for (const nudge of candidates) {
        const coordinate = nudge.entityId ?? nudge.docAnchor;
        if (!coordinate || !formatNudges([nudge])) continue;
        const entry = { nudge, ...(!nudge.entityId && nudge.docAnchor ? { docRevision: docRevision(nudge) } : {}) };
        if (!current(entry, input.ownerUserId)) continue;
        const last = lastRendered ? lastRendered.get(coordinate, input.threadId, input.catId)?.renderedAt : undefined;
        if (last != null && now - last < COOLDOWN_MS) {
          suppressed.push({ nudge, reason: 'recurrence_caught' });
          continue;
        }
        if (accepted.length >= 3 || formatNudges([...accepted.map(({ nudge }) => nudge), nudge]).length > input.presentationBudget.maxChars) {
          suppressed.push({ nudge, reason: 'context_suppressed' });
          continue;
        }
        accepted.push(entry);
      }

      if (!(accepted.length || suppressed.length)) return { fragments: [] };
      caller?.signal?.throwIfAborted();
      const opaqueRef = randomUUID();
      const text = formatNudges(accepted.map(({ nudge }) => nudge));
      const result: PendingTurn = {
        triggerId: trigger.id,
        opaqueRef,
        nudges: accepted,
        suppressed,
        ...(text ? { fragment: {
          id: 'entity-reading',
          tier: 'hint',
          text,
          presentationKey: 'entity-reading',
          sourceRefs: [opaqueRef],
        } } : {}),
      };
      pending.set(invocationKey, result);
      return visibleTurn(result);
    },
    async ended(value: unknown, caller?: HookCaller): Promise<void> {
      const parsed = endedSchema.safeParse(value);
      if (!parsed.success) return;
      const input = parsed.data;
      const invocationKey = key(input);
      const turn = pending.get(invocationKey);
      if (!turn || turn.triggerId !== input.userMessageRef || !(await authorised(input, turn.triggerId, caller))) return;
      const delivered = input.deliveredReceipts?.some((receipt) => receipt.hookId === turn.fragment?.id &&
        receipt.opaqueRef === turn.opaqueRef) ?? false;
      await storage.runWrite(async () => {
        await source.assertCurrent();
        caller?.signal?.throwIfAborted();
        const deliveredNudges = delivered ? turn.nudges.filter((candidate) => current(candidate, input.ownerUserId)) : [];
        if (deliveredNudges.length || turn.suppressed.length) {
          writer ??= new EntityNudgeEventStore(db);
          const events = writer;
          const record = (nudge: NudgePayload) => ({
            threadId: input.threadId,
            catId: input.catId,
            invocationId: input.invocationId,
            sourceMessageId: turn.triggerId,
            entityId: nudge.entityId ?? nudge.docAnchor ?? nudge.matchedAlias,
            aliasMatched: nudge.matchedAlias,
            sourceFamily: nudge.telemetry.sourceFamily,
            aliasClass: nudge.telemetry.aliasClass,
            renderedAt: Date.now(),
          });
          const eventId = (row: ReturnType<typeof record>, outcome: string) =>
            createHash('sha256').update(JSON.stringify([invocationKey, turn.opaqueRef, turn.triggerId, row.entityId, outcome])).digest('hex');
          db.transaction(() => {
            for (const { nudge } of deliveredNudges) {
              const row = record(nudge);
              events.recordDelivered(row, eventId(row, 'delivered'));
            }
            for (const { nudge, reason } of turn.suppressed) {
              const row = record(nudge);
              events.recordSuppressed({ ...row, reason }, eventId(row, reason));
            }
          })();
        }
        pending.delete(invocationKey);
      });
    },
  };
}
