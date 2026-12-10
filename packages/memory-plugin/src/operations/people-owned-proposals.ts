import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { asrPersonMemoryDynamicSceneEntryV1Schema, writeOpportunityLineageV1Schema, type OwnerMessageSourceResult, type PeopleProposalMessageCoordinate, personIdentitySchema, peopleProposalDecideInputSchema, peopleProposalStatusInputSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryApprovalReadInput, MemoryApprovalRecordPage } from '@clowder-ai/plugin-memory-contract/proposals';
import type { ModulePluginHostShape, PluginActionContext, PluginActionHandler } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { EntityRegistryStore } from '../entity/EntityRegistry.js';
import { createPrivatePeopleStore } from '../people/people-private-store.js';
import type { MemoryHostPorts } from '../host-port.js';
import { PersonMemoryRecallService } from '../people/PersonMemoryRecallService.js';
import { createProactiveRegistry } from '../proactive-memory/registry.js';
import { createWorkspacePersonResolver } from '../people/WorkspacePersonResolver.js';
import { PersonMemoryOwnerSourceReader } from '../people/PersonMemoryOwnerSourceReader.js';
import { readPrivateAsrReentryCandidates } from '../people/private-asr-reentry.js';
import { createPrivateWriteOpportunities } from '../people/private-write-opportunities.js';
import { parseStoredCandidate } from '../people/person-memory-decision-types.js';
import { createPrivatePeopleCallbackRedaction } from '../people/person-memory-redaction.js';
import { storedPersonCandidateSchema } from '../people/stored-person-candidate.js';
import { memorySqliteBinding } from '../sqlite-binding-path.js';
import { createPrivateDeferredDispatch } from './people-private-deferred.js';
import { createPrivatePeoplePersonForget } from './people-person-forget.js';
import { createPrivatePeopleProposalForget } from './people-private-proposal-forget.js';
import { createPrivatePeopleBrowserAction, createPrivatePeopleRedaction } from './people-browser-owner-actions.js';
import { createPrivatePeopleCallbackMutations } from './people-owner-mutations.js';
import { dispatchPeopleProposal } from './people-propose.js';
import { createPrivatePeopleFeedbackContext } from './people-feedback-context.js';
import { createPrivatePeopleDispositionEpisodes } from './people-disposition-episodes.js';
import { createPersonEntityCueSource } from './people-entity-cue-source.js';
import { createPrivatePeopleRecallDisplay } from './people-recall-display.js';
import { createPeopleCallbackReads, createPeopleOwnerReads, createPrivatePeopleRead, createPrivatePeopleRecallRead, projectProposalStatus } from './people-read.js';
import { dispatchPeopleProposalTransition } from './people-write.js';

type Actor = PluginActionContext & {
  readonly browserAuthority?: 'session' | 'confirmed';
  readonly ownerDisplayName?: string;
};
type OwnerContext = Parameters<PluginActionHandler>[2];
const missing = { error: 'not_available' } as const;
const noSource = { status: 'unavailable', reason: 'message_ineligible' } as const;
const quoteComment = z.object({ kind: z.literal('quote'), comment: z.string() }).passthrough();

function browserOwner(actor: Actor | undefined, ownerContext: OwnerContext) {
  if (actor && (actor.catId !== 'user' || (ownerContext && ownerContext.userId !== actor.userId))) return;
  return ownerContext ?? (actor?.ownerAuthProvenance === 'strict' || actor?.browserAuthority ? actor : undefined);
}

export async function openWorkerPeopleProposals(
  dataPath: string,
  evidence: Database.Database,
  host: {
    messaging: Pick<ModulePluginHostShape['messaging'], 'get' | 'send' | 'readPublished'>;
    threads: Pick<ModulePluginHostShape['threads'], 'get' | 'history'>;
  },
) {
  await mkdir(dataPath, { recursive: true });
  const db = new Database(join(dataPath, 'people-proposals.sqlite'), { nativeBinding: memorySqliteBinding() });
  db.pragma('journal_mode = WAL');
  let tail = Promise.resolve();
  let closing: Promise<void> | undefined;
  const runWrite = <T>(work: () => T | Promise<T>) => {
    if (closing) return Promise.reject(new Error('private people store is closed'));
    const result = tail.then(work);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const store = createPrivatePeopleStore(db, runWrite);
  const opportunities = createPrivateWriteOpportunities(db, runWrite);

  const executeDeferred = createPrivateDeferredDispatch(store.deferred, opportunities);
  const registry = new EntityRegistryStore(evidence);

  const readProposalMessage = (
    userId: string,
    assertCurrent: () => Promise<void>,
    canReadThread?: MemoryHostPorts['memorySource']['canReadThread'],
  ) => async ({ messageId, attachmentLocator, threadId }: PeopleProposalMessageCoordinate & { threadId?: string }): Promise<OwnerMessageSourceResult> => {
      const message = await host.messaging.get(messageId);
      if (!message || message.userId !== userId || message.from?.kind !== 'user' ||
        (message.deliveryStatus !== undefined && message.deliveryStatus !== 'delivered')) return noSource;
      if (threadId !== undefined && message.threadId !== threadId) return noSource;
      const thread = await host.threads.get(message.threadId);
      if (!thread || (canReadThread && !(await canReadThread(message.threadId)))) return noSource;
      await assertCurrent();
      const quoteComments = (message.contentBlocks ?? []).flatMap((block, contentBlockIndex) => {
        const quote = block.type === 'context_attachment' ? quoteComment.safeParse(block.attachment) : undefined;
        return quote?.success ? [{ contentBlockIndex, attachment: quote.data }] : [];
      });
      const selectedAttachment = attachmentLocator?.surface === 'content_block'
        ? message.contentBlocks?.[attachmentLocator.index]
        : attachmentLocator ? message.extra?.rich?.blocks[attachmentLocator.index] : undefined;
      return {
        status: 'ready', messageId, threadId: message.threadId, title: thread.title ?? null,
        occurredAt: message.timestamp, content: message.content, quoteComments, selectedAttachment,
      };
    };

  const readAnnotations = async (ref: { threadId: string; messageId: string }) => {
    const message = await host.messaging.readPublished?.(ref);
    return message ? { userId: message.userId, author: message.from?.kind ?? 'unknown',
      annotations: message.publication.annotations ?? [] } : null;
  };

  let clearReadBudget: ((owner: string, personId: string) => void) | undefined;
  return {
    createEntityCueSource(assertCurrent: () => Promise<void>) {
      const history = host.threads.history?.bind(host.threads);
      if (!history) return undefined;
      return createPersonEntityCueSource((owner) => new PersonMemoryRecallService(
        createPrivatePeopleRead(store.forOwner(owner, assertCurrent)),
        createWorkspacePersonResolver(registry),
      ), history);
    },
    createRecallRead(owner: string, source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>) {
      return createPrivatePeopleRecallRead(store, owner, source);
    },
    createRecallDisplay(source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent' | 'canReadThread' | 'readMessage' | 'messageAvailability'>) {
      return createPrivatePeopleRecallDisplay(store, source);
    },
    createRecurrenceRegistry() {
      return createProactiveRegistry(evidence, store, registry);
    },
    createFeedbackContext(owner: string, displayName?: string) {
      const list = evidence.prepare<[string, string], string>(`
        SELECT proposal_json FROM memory_entity_proposals
        WHERE owner_user_id=? AND json_extract(proposal_json, '$.status')=?
      `).pluck();
      type Projection = Awaited<ReturnType<Parameters<typeof createPrivatePeopleFeedbackContext>[2]>>[number];
      return createPrivatePeopleFeedbackContext(store, registry, async (userId, state) =>
        list.all(userId, state).map((row): Projection => JSON.parse(row)), owner, displayName);
    },
    createDispositionEpisodes(source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>) {
      return createPrivatePeopleDispositionEpisodes(store, source);
    },
    createCallbackMutations() {
      return createPrivatePeopleCallbackMutations(store, opportunities);
    },
    async createCallbackReads(
      storage: Parameters<typeof createPeopleCallbackReads>[0],
      source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>,
    ) {
      const reads = await createPeopleCallbackReads(storage, source, store);
      clearReadBudget = reads.clearPerson;
      return reads;
    },
    createOwnerReads(
      storage: Parameters<typeof createPeopleOwnerReads>[0],
      source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller' | 'canReadThread'>,
      owner: string,
    ) {
      const readOwnerMessage = readProposalMessage(owner, source.assertCurrent.bind(source), source.canReadThread.bind(source));
      return createPeopleOwnerReads(storage, source, createPrivatePeopleRead(store.forOwner(owner, source.assertCurrent.bind(source))),
        owner, { readOwnerMessage });
    },
    createOwnerActions(
      source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller' | 'canReadThread'>,
      owner: string,
    ) {
      return createPrivatePeopleBrowserAction(store, opportunities, source, owner, new PersonMemoryOwnerSourceReader({
        readOwnerMessage: readProposalMessage(owner, source.assertCurrent.bind(source), source.canReadThread.bind(source)),
      }));
    },
    createOwnerRedaction(source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>, owner: string) {
      return createPrivatePeopleRedaction(store, opportunities, source, owner);
    },
    createCallbackRedaction(source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>) {
      return createPrivatePeopleCallbackRedaction(store, opportunities, source);
    },
    createPersonForget(source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>, owner?: string) {
      return createPrivatePeoplePersonForget(store, opportunities, source, owner,
        (userId, personId) => clearReadBudget?.(userId, personId));
    },
    createProposalForget(source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>, owner?: string) {
      return createPrivatePeopleProposalForget(store, opportunities, source, owner);
    },
    asrPresentation: {
      opportunities,
      async read(input: { ownerUserId: string; threadId: string; catId: string; originTriggerMessageId: string }) {
        const source = { kind: 'message' as const, threadId: input.threadId, messageId: input.originTriggerMessageId };
        const original = await readAnnotations(source);
        if (!original || original.author !== 'user' || original.userId !== input.ownerUserId)
          return readPrivateAsrReentryCandidates(store.deferred, { ...input, now: Date.now() }, readAnnotations, opportunities);
        return original.annotations.flatMap((value) => {
          const parsed = asrPersonMemoryDynamicSceneEntryV1Schema.safeParse(value);
          if (!parsed.success || parsed.data.opportunity.generation !== 1) return [];
          return [{ scene: parsed.data, source }];
        });
      },
    },
    asrReentry: { read: readAnnotations, opportunities },
    async importHistorical() {
      await store.importHistorical(dataPath);
      await store.deferred.importHistorical(dataPath);
      await opportunities.importHistorical(dataPath);
    },

    async deferred(
      operation: Parameters<typeof executeDeferred>[0],
      input: unknown,
      actor?: Actor,
    ) {
      if (!actor) return missing;
      const { userId, catId, threadId, invocationId, originTriggerMessageId, assertCurrent, browserAuthority } = actor;
      const scoped = store.forOwner(userId, assertCurrent);
      return executeDeferred(operation, input, {
        source: {
          async caller() {
            return {
              userId, viewer: catId === 'user' ? { type: 'user' } : { type: 'cat', catId },
              threadId, invocationId, triggerMessageId: originTriggerMessageId,
              privateOwnerAccess: catId === 'user' &&
                (browserAuthority === 'confirmed' || (operation === 'people.deferred.list' && browserAuthority === 'session')),
            };
          },
          assertCurrent,
        },
        read: {
          async get(key) { return scoped.get(key); },
          async members(key) { return scoped.ordered(key).map(({ member }) => member); },
          readProposalMessage: readProposalMessage(userId, assertCurrent),
        },
        registry,
        ownerAuthProvenance: actor.ownerAuthProvenance,
      });
    },

    deferredStore: store.deferred,
    abstain: opportunities.abstain,
    async capture(input: unknown, actor?: Actor) {
      if (!actor || actor.catId === 'user' || !actor.originTriggerMessageId)
        return { error: 'Exact source message is required for an approval proposal' };
      if (!actor.ownerDisplayName) return { error: 'Person memory unavailable' };
      const { userId, catId, threadId, invocationId, originTriggerMessageId, assertCurrent, ownerDisplayName } = actor;
      await assertCurrent();
      let failure: { error: string; reason?: string } | undefined;
      const scoped = store.forOwner(userId, assertCurrent, {
        settle(row, phase, claimed) {
          const next = row.writeOpportunityLineage;
          if (!next) return false;
          const prior = claimed?.writeOpportunityLineage;
          if (row.deferredReceiptId && (!prior || next.dedupeLineage !== prior.dedupeLineage ||
            next.reflexId !== prior.reflexId || next.reflexVersion !== prior.reflexVersion || next.generation !== prior.generation + 1)) {
            failure = { error: 'write_opportunity_ref_mismatch' };
            return false;
          }
          const head = 'write_lineage_'.length;
          const canonical = 'write_opp_' + next.dedupeLineage.slice(head, head + 24) + next.generation.toString(16).padStart(8, '0');
          if (next.opportunityId !== canonical || (!row.deferredReceiptId && next.generation !== 1)) {
            failure = { error: 'write_opportunity_ref_mismatch' };
            return false;
          }
          failure = opportunities.reserveOrCommitProposal(actor, next, row.candidateId, Date.now(), phase, Boolean(prior));
          return failure === undefined;
        },
        release(row) {
          if (row.writeOpportunityLineage)
            opportunities.releaseProposedOpportunity(userId, row.writeOpportunityLineage.opportunityId, row.candidateId);
        },
      });
      const result = await dispatchPeopleProposal({
        db: evidence,
        source: {
          async caller() {
            return { userId, viewer: { type: 'cat', catId }, threadId, invocationId, triggerMessageId: originTriggerMessageId };
          },
          assertCurrent,
        },
        read: {
          async get(key) { return scoped.get(key); },
          readProposalMessage: readProposalMessage(userId, assertCurrent),
        },
        changePublication: scoped.write.changePublication,
        bindOwnedOpportunity(ref, deferred) {
          const bound = opportunities.resolveDeferred(actor, ref, Date.now(), deferred);
          if ('error' in bound || bound.status === 'absent') return bound;
          const { reflexId, reflexVersion, opportunityId, dedupeLineage, generation } = bound.record;
          return { status: 'resolved', lineage: writeOpportunityLineageV1Schema.parse({
            reflexId, reflexVersion, opportunityId, dedupeLineage, generation,
          }) };
        },
        ingress: {
          checkDispositionCandidate: scoped.write.checkDispositionCandidate,
          readDispositionBinding: scoped.write.readDispositionBinding,
          readDispositionLocator: scoped.write.readDispositionLocator,
          async ownerDisplayName() { return ownerDisplayName; },
          async bindDeferredReceipt({ receiptId, claimId }) {
            const result = await store.deferred.bindProcessorInvocation({
              ownerUserId: userId, receiptId, claimId, processorCatId: catId, processingThreadId: threadId,
              processingMessageId: originTriggerMessageId, processorInvocationId: invocationId, now: Date.now(),
            }, assertCurrent);
            return 'receipt' in result ? result.receipt : null;
          },
          async prepareApprovalWitness({ proposalId, originRef, createdAt, cardBlock, cardContent }) {
            const origin = await host.messaging.get(originRef.messageId);
            if (!origin || origin.userId !== userId || origin.from?.kind === 'system' ||
              origin.threadId !== originRef.threadId)
              return { status: 'rejected_before_card', error: 'origin_not_eligible' };
            // The generic send ledger retains the canonical card ID after an acknowledgement is lost.
            const saved = await host.messaging.send({
              threadId: originRef.threadId, idempotencyKey: 'approval:F276:' + proposalId,
              payload: {
                provenance: { epistemicStatus: 'inference' },
                elements: [
                  { elementId: 'title-' + proposalId, kind: 'text', payload: { text: cardContent } },
                  { elementId: cardBlock.id, kind: 'rich_block',
                    payload: { ...cardBlock, meta: {
                      ...cardBlock.meta, approval: { producerId: 'F276', canonicalProposalId: proposalId },
                    } } },
                ],
              },
            });
            if (saved.threadId !== originRef.threadId) throw new Error('F276 card delivery thread changed');
            await assertCurrent();
            return { status: 'prepared', envelope: {
              canonicalProposalId: proposalId, sourceFeatureId: 'F276', ownerUserId: userId, requesterCatId: catId,
              originRef, createdAt, approvalCardRef: { threadId: saved.threadId, messageId: saved.messageId },
            } };
          },
          async finishApprovalWitness() {
            // The generic Messaging carrier already publishes the stored message.
            await assertCurrent();
          },
        },
      }, input);
      return failure ?? result;
    },

    async decide(value: unknown, actor?: Actor, ownerContext?: OwnerContext) {
      const owner = browserOwner(actor, ownerContext);
      if (!owner || (ownerContext?.kind === 'owner-http-request' && ownerContext.operation !== 'write')) return missing;
      const command = peopleProposalDecideInputSchema.parse(value);
      const { userId, assertCurrent } = owner;
      await assertCurrent();
      const scoped = store.forOwner(userId, assertCurrent);
      const candidate = parseStoredCandidate(scoped.get({ family: 'candidate', id: command.proposalId }));
      if (!candidate) return missing;
      if (command.action === 'approve' && candidate.publication.state !== 'anchored') return { error: 'proposal_not_anchored' };
      return dispatchPeopleProposalTransition({
        async caller() {
          return { userId, viewer: { type: 'user' }, threadId: actor?.threadId ?? 'default',
            invocationId: actor?.invocationId ?? 'owner' };
        },
        assertCurrent,
      }, { async get(key) { return scoped.get(key); } }, scoped.write, command);
    },

    async status(value: unknown, actor?: Actor, ownerContext?: OwnerContext) {
      const { proposalId, audience } = peopleProposalStatusInputSchema.parse(value);
      const owner = audience === 'browser_owner' ? browserOwner(actor, ownerContext) : actor;
      if (!owner) return missing;
      await owner.assertCurrent();
      const scoped = store.forOwner(owner.userId, owner.assertCurrent);
      const row = parseStoredCandidate(scoped.get({ family: 'candidate', id: proposalId }));
      if (!row || row.ownerUserId !== owner.userId) return missing;
      const view = projectProposalStatus(storedPersonCandidateSchema.parse(row));
      return audience === 'browser_owner' ? { view, sourceThreadId: row.sourceMessageRef.threadId } : view;
    },

    async readApprovalRecords(input: MemoryApprovalReadInput, owner: string): Promise<MemoryApprovalRecordPage> {
      if (input.featureId !== 'F276') return { records: [], frontier: null, hasMore: false };
      const scoped = store.forOwner(owner, async () => {});
      const history = scoped.ordered({ family: 'settled' }).reverse();
      const before = input.kind === 'settled_page' ? input.before : undefined;
      const entries = input.kind === 'decision'
        ? [{ member: input.proposalId, score: history.find(({ member }) => member === input.proposalId)?.score ?? null }]
        : input.kind === 'pending' ? scoped.ordered({ family: 'pending' }).reverse()
        : history.filter(({ member, score }) => !before || (score ?? 0) < before.decidedAt ||
          (score === before.decidedAt && (before.proposalId === null || member < before.proposalId)));
      const limit = input.kind === 'settled' ? input.limit ?? 50 : input.kind === 'settled_page' ? input.limit : entries.length;
      const selected = entries.slice(0, limit);
      const last = selected.at(-1);
      const records = selected.flatMap(({ member, score }) => {
        const raw = scoped.get({ family: 'candidate', id: member });
        const candidate = parseStoredCandidate(raw);
        if (!raw || !candidate || candidate.ownerUserId !== owner) return [];
        const personId = candidate.state === 'materialized' ? candidate.materializedPersonId : undefined;
        const personRaw = personId ? scoped.get({ family: 'person', id: personId }) : null;
        const personDisplayName = personRaw ? personIdentitySchema.parse(JSON.parse(personRaw)).displayName : undefined;
        return [{ featureId: 'F276' as const, proposal: raw, decisionTime: score ?? undefined, personDisplayName }];
      });
      return { records, hasMore: input.kind === 'settled_page' && entries.length > limit,
        frontier: input.kind === 'settled_page' && last?.score != null
          ? { decidedAt: last.score, proposalId: last.member } : null };
    },

    close() { return (closing ??= tail.then(() => { db.close(); })); },
  };
}
