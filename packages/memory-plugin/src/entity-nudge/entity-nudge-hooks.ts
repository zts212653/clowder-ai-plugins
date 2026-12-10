import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';
import { createHash, randomUUID } from 'node:crypto';

import type { TurnInitResult, TurnPresentationOffer, TurnProviderSettlePayload, TurnProviderSettleResult } from '@clowder-ai/plugin-contract';
import type { CueEnvelopeV1 } from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';

import { formatMemoryCues } from '../cue/format-memory-cues.js';
import type { MemoryCueDrillHandleService } from '../cue/MemoryCueDrillHandleService.js';
import type { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { buildCueEnvelope } from '../cue/MemoryCueResolverRegistry.js';
import { admitRecallOpportunity, getRecallOpportunityCatalogEntry } from '../cue/RecallOpportunityCatalog.js';
import type { createPersonEntityCueSource } from '../operations/people-entity-cue-source.js';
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
  sessionEpoch: z.number().int().nonnegative().optional(),
  presentation: z.object({ phase: z.literal('prepare_presentation'), attemptRef: id }).optional(),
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
  cue?: CueEnvelopeV1;
}

interface PendingTurn {
  triggerId: string;
  opaqueRef: string;
  fragment?: NudgeFragment;
  offer?: { attemptRef: string; sessionEpoch: number; triggerRevision: string; value: TurnPresentationOffer };
  settled?: true;
  nudges: PendingNudge[];
  suppressed: Array<{ nudge: NudgePayload; reason: 'recurrence_caught' | 'context_suppressed' }>;
}

export function createEntityNudgeHooks(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  cues?: {
    people: ReturnType<typeof createPersonEntityCueSource>;
    handles: Pick<MemoryCueDrillHandleService, 'issue'>;
    episodes: Pick<MemoryCueEpisodeStore, 'append'>;
  },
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
      WHERE d.anchor = ? AND a.alias = ? AND d.status NOT IN ('invalidated', 'retired', 'superseded')${threadRecallDocumentGuard(db, 'd.anchor')}
    `).get(nudge.docAnchor!, nudge.matchedAlias);
    return row ? JSON.stringify(row) : undefined;
  };
  const current = ({ nudge, docRevision: expected }: PendingNudge, owner: string) => nudge.entityId
    ? !!nudge.sourceRevision && registry.isCurrentVisibleRevision(nudge.entityId, nudge.sourceRevision, owner)
    : expected !== undefined && docRevision(nudge) === expected;
  const visibleTurn = (turn: PendingTurn | undefined): TurnInitResult =>
    turn?.fragment ? { fragments: [turn.fragment], receipts: [{ hookId: turn.fragment.id, opaqueRef: turn.opaqueRef }] } : { fragments: [] };
  const findOffer = (input: TurnProviderSettlePayload, caller?: HookCaller) => {
    if (caller?.userId !== input.ownerUserId || caller.catId !== input.catId ||
      caller.threadId !== input.threadId || caller.invocationId !== input.invocationId) return;
    const turn = pending.get(key(input));
    return turn?.offer?.attemptRef === input.attemptRef && turn.offer.sessionEpoch === input.sessionEpoch ? turn : undefined;
  };

  async function currentOffer(turn: PendingTurn, input: Scope) {
    const offer = turn.offer;
    if (!cues || !offer || offer.value.expiresAt <= Date.now()) return false;
    const message = await cues.people.readOwnerMessage(input.ownerUserId, input.threadId, turn.triggerId);
    if (message?.sourceRevision !== offer.triggerRevision) return false;
    const latest = await Promise.all(turn.nudges.map(async ({ cue, nudge }) => {
      if (!cue || !nudge.entityId) return true;
      const person = await cues.people.resolve(input.ownerUserId, nudge.entityId);
      return person?.anchor === cue.source.anchor && person.revision === cue.source.revision;
    }));
    return latest.every(Boolean) && turn.nudges.every((candidate) => current(candidate, input.ownerUserId));
  }

  function record(input: Scope, turn: PendingTurn, delivered: boolean, occurredAt: number) {
    const deliveredNudges = delivered ? turn.nudges.filter((candidate) => current(candidate, input.ownerUserId)) : [];
    if (deliveredNudges.length === 0 && turn.suppressed.length === 0) return;
    writer ??= new EntityNudgeEventStore(db);
    const events = writer;
    const row = (nudge: NudgePayload) => ({
      threadId: input.threadId,
      catId: input.catId,
      invocationId: input.invocationId,
      sourceMessageId: turn.triggerId,
      entityId: nudge.entityId ?? nudge.docAnchor ?? nudge.matchedAlias,
      aliasMatched: nudge.matchedAlias,
      sourceFamily: nudge.telemetry.sourceFamily,
      aliasClass: nudge.telemetry.aliasClass,
      renderedAt: occurredAt,
    });
    const eventId = (coordinate: string, outcome: string) =>
      createHash('sha256').update(JSON.stringify([key(input), turn.opaqueRef, coordinate, outcome])).digest('hex');
    db.transaction(() => {
      for (const { nudge, cue } of deliveredNudges) {
        const entry = row(nudge);
        events.recordDelivered(entry, eventId(entry.entityId, 'delivered'));
        if (cue && cues) {
          const idempotencyKey = 'memory-cue-presented-' + eventId(cue.cueId, 'presented').slice(0, 40);
          cues.episodes.append({
            eventId: idempotencyKey, idempotencyKey, cueId: cue.cueId, opportunityId: cue.opportunityId,
            scope: cue.scope, consumerCatId: input.catId, resolverFamily: cue.resolverFamily,
            sourceAnchor: cue.source.anchor, sourceRevision: cue.source.revision,
            catalogVersion: cue.catalogVersion, resolverVersion: cue.resolverVersion,
            axis: 'consumption', consumptionOutcome: 'presented', occurredAt,
          });
        }
      }
      for (const { nudge, reason } of turn.suppressed) {
        const entry = row(nudge);
        events.recordSuppressed({ ...entry, reason }, eventId(entry.entityId, reason));
      }
    }).immediate();
  }

  return {
    offeredRef(input: TurnProviderSettlePayload, caller?: HookCaller) {
      return findOffer(input, caller)?.offer?.value.opaqueRef;
    },
    async settle(input: TurnProviderSettlePayload, caller?: HookCaller): Promise<TurnProviderSettleResult> {
      const turn = findOffer(input, caller);
      const offer = turn?.offer?.value;
      const { delivery, deliveredRefs } = input;
      if (!turn || !offer || !delivery || !deliveredRefs.includes(offer.opaqueRef) ||
        delivery.occurredAt < offer.validFrom || delivery.occurredAt >= offer.expiresAt) return { settledRefs: [] };
      return storage.runWrite(async () => {
        if (turn.settled) return { settledRefs: [offer.opaqueRef] };
        if (!(await currentOffer(turn, input))) return { settledRefs: [] };
        await source.assertCurrent();
        caller?.signal?.throwIfAborted();
        if (!turn.nudges.every((candidate) => current(candidate, input.ownerUserId))) return { settledRefs: [] };
        record(input, turn, true, delivery.occurredAt);
        turn.settled = true;
        return { settledRefs: [offer.opaqueRef] };
      });
    },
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
        const offer = previous?.offer?.value;
        if (previous && offer) {
          const ref = offer.opaqueRef;
          const requested = validation.fragments.some((fragment) => fragment.id === ref &&
            fragment.presentationKey === ref && fragment.opaqueRefs.includes(ref));
          if (requested && input.sessionEpoch === previous.offer?.sessionEpoch && await currentOffer(previous, input)) {
            return { fragments: [{ id: ref, tier: 'context', text: '' }] };
          }
          return { fragments: [] };
        }
        const fragment = previous?.fragment;
        const exists = fragment && validation.fragments.some((entry) => entry.id === fragment.id &&
          entry.presentationKey === fragment.presentationKey && entry.opaqueRefs.includes(previous.opaqueRef));
        return exists && previous.nudges.every((candidate) => current(candidate, input.ownerUserId))
          ? visibleTurn(previous)
          : { fragments: [] };
      }
      if (previous?.offer) {
        const attemptRef = input.presentation?.attemptRef;
        if (attemptRef && input.sessionEpoch === previous.offer.sessionEpoch && await currentOffer(previous, input)) {
          previous.offer.attemptRef = attemptRef;
          return { fragments: [], presentationPlan: { attemptRef, offers: [previous.offer.value], omitted: [] } };
        }
        return { fragments: [] };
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
      const triggerSource = cues && input.presentation && input.sessionEpoch !== undefined && candidates.some(({ entityId }) => entityId?.startsWith('person:'))
        ? await cues.people.readOwnerMessage(input.ownerUserId, input.threadId, trigger.id) : null;
      const cueText: string[] = [];
      for (const nudge of candidates) {
        const coordinate = nudge.entityId ?? nudge.docAnchor;
        if (!coordinate) continue;
        const entry: PendingNudge = { nudge, ...(!nudge.entityId && nudge.docAnchor ? { docRevision: docRevision(nudge) } : {}) };
        if (!current(entry, input.ownerUserId)) continue;
        const last = lastRendered ? lastRendered.get(coordinate, input.threadId, input.catId)?.renderedAt : undefined;
        if (last != null && now - last < COOLDOWN_MS) {
          suppressed.push({ nudge, reason: 'recurrence_caught' });
          continue;
        }
        const authored = formatNudges([nudge]);
        const person = nudge.sourceRevision && nudge.entityId && cues && triggerSource
          ? await cues.people.resolve(input.ownerUserId, nudge.entityId) : null;
        let typed = '';
        if (person && nudge.entityId && nudge.sourceRevision && cues) {
          const scope = { ownerUserId: input.ownerUserId, threadId: input.threadId, invocationId: input.invocationId };
          const payload = { entityId: nudge.entityId, matchedAlias: nudge.matchedAlias,
            sourceRevision: nudge.sourceRevision, sourceMessageId: trigger.id };
          const digest = createHash('sha256').update(
            ['subject_seen', 'entity_nudge', input.threadId, JSON.stringify(payload)].join('\0'),
          ).digest('hex').slice(0, 40);
          const opportunity = admitRecallOpportunity({
            v: 1, kind: 'subject_seen', producer: 'entity_nudge', consumer: 'agent_route',
            scope, payload, occurredAt: now, opportunityId: 'memory-cue-opportunity-' + digest,
          }, scope);
          if (opportunity) {
            const { expiresAfterMs, maxPromptTokens } = getRecallOpportunityCatalogEntry(opportunity);
            const cue = buildCueEnvelope({
              opportunity, family: 'person_entity', resolverVersion: 1, source: person,
              whyNow: 'An exact named subject is present in the current decision frame.',
              context: { now, expiresAt: now + expiresAfterMs, consumerCatId: input.catId,
                createDrillHandle: (coordinate) => cues.handles.issue(coordinate) },
            });
            typed = formatMemoryCues([cue], { maxTokens: maxPromptTokens, pointerOnly: true }).text;
            if (typed) entry.cue = cue;
          }
        }
        if (!authored && !typed) continue;
        if (!current(entry, input.ownerUserId)) continue;
        const total = [...cueText, typed, formatNudges([...accepted.map(({ nudge }) => nudge), nudge])]
          .filter(Boolean).join('\n\n').length;
        if (accepted.length >= 3 || total > input.presentationBudget.maxChars) {
          suppressed.push({ nudge, reason: 'context_suppressed' });
          continue;
        }
        accepted.push(entry);
        if (typed) cueText.push(typed);
      }

      if (!(accepted.length || suppressed.length)) return { fragments: [] };
      caller?.signal?.throwIfAborted();
      const opaqueRef = randomUUID();
      const reading = formatNudges(accepted.map(({ nudge }) => nudge));
      const text = [...cueText, reading].filter(Boolean).join('\n\n');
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
      const cue = accepted.find((entry) => entry.cue)?.cue;
      if (cue?.expiresAt !== undefined && input.presentation && input.sessionEpoch !== undefined && triggerSource) {
        const ref = result.opaqueRef;
        const { attemptRef } = input.presentation;
        const subjectKey = 'entity-reading:' + ref;
        const asOf = { kind: 'version' as const, value: ref };
        const offer: TurnPresentationOffer = {
          opaqueRef: ref, validFrom: now, expiresAt: cue.expiresAt, revalidate: true as const,
          envelope: {
            candidate: { subjectKey, asOf, sourceTier: 'T2', requested: 'pointer', epistemicCeiling: 'pointer' },
            segments: { pointer: text },
            admission: {
              opportunityId: cue.opportunityId, opportunityKind: 'recall', producerOwner: 'entity_nudge',
              consumerScope: { kind: 'invocation', ...cue.scope },
              entryVersion: 'recall-catalog:' + cue.catalogVersion + ':subject_seen:entity_nudge',
              subjectKey, asOf, sourceRefs: [ref], eligibleSurfaces: ['dynamic_context'],
              presentationPolicyRef: 'F296.OpportunityPresentation', tokenBudget: input.presentationBudget.maxChars,
              dedupeKey: subjectKey, expiresAt: cue.expiresAt, epistemicCeiling: 'pointer',
              invalidators: cue.invalidators.map((ref) => ({ owner: 'entity_nudge', ref })),
            },
          },
        };
        result.offer = { attemptRef, sessionEpoch: input.sessionEpoch, triggerRevision: triggerSource.sourceRevision, value: offer };
        result.fragment = undefined;
        pending.set(invocationKey, result);
        return { fragments: [], presentationPlan: { attemptRef, offers: [offer], omitted: [] } };
      }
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
        if (!turn.settled) record(input, turn, delivered, Date.now());
        pending.delete(invocationKey);
      });
    },
  };
}
