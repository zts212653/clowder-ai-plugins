import { requireAuthorizedHuman, requireConnection } from './connection-authority.js';
import { CollectiveServiceError } from './errors.js';
import { createStableId, type PersistentServiceState } from './persistence.js';
import type { MutableServiceState, ServiceState } from './state.js';
import {
  advanceV1Delivery, appendV1Message, cancelV1Deliveries, projectV1Delivery, refreshV1Stages,
} from './v1-delivery.js';
import {
  v1AddMembers, v1BindCat, v1CreateSession, v1Decision, v1FinishRequest, v1Lifecycle, v1PublishResource,
  v1RegisterEndpoint, v1Send, v1WorkRequest,
  type V1Binding, type V1Delivery, type V1Record,
} from './v1-model.js';

import { active, badMember, currentHuman, forbidden, requireActiveMembers, unavailable, visible } from './v1-session-authority.js';
import { canMentionV1Binding, reconcileV1BoundCats, V1EndpointPresence } from './v1-endpoints.js';
import { detailV1Session, listV1ReturnTargets, listV1Sessions, projectV1Session } from './v1-session-view.js';

type Audience = { collectiveId: string; memberHumanIds: readonly string[] };

export class CollectiveV1Sessions {
  private readonly endpoints: V1EndpointPresence;
  private readonly listeners = new Set<(audience: Audience) => void>();

  constructor(private readonly persistence: PersistentServiceState, private readonly now: () => number) {
    this.endpoints = new V1EndpointPresence(now, connectionId =>
      this.notifyExecuting(connectionId, persistence.snapshot()),
    );
  }
  close() { this.endpoints.close(); }

  private changed(audience: Audience) {
    for (const listener of this.listeners) listener(audience);
  }
  private notifyExecuting(connectionId: string, state: ServiceState) {
    for (const record of Object.values(state.v1Sessions ?? {})) {
      if (record.deliveries.some(delivery => delivery.connectionId === connectionId && delivery.stage === 'executing'))
        this.changed(record.session);
    }
  }

  subscribe(token: string, address: { collectiveId: string } | { connectionId: string }, notify: () => void) {
    const current = () => {
      const state = this.persistence.snapshot();
      if ('collectiveId' in address) return { collectiveId: address.collectiveId, human: currentHuman(state, token, address.collectiveId) };
      const { connection, human } = this.endpointHuman(state, token, address.connectionId);
      return { collectiveId: connection.collectiveId, human };
    };
    current();
    const safeListener = (audience: Audience) => {
      try {
        const { collectiveId, human } = current();
        if (audience.collectiveId === collectiveId && audience.memberHumanIds.includes(human.humanId)) notify();
      } catch { this.listeners.delete(safeListener); }
    };
    this.listeners.add(safeListener);
    return () => { this.listeners.delete(safeListener); };
  }

  list(collectiveId: string, token: string) {
    return listV1Sessions(this.persistence.snapshot(), collectiveId, token);
  }
  detail(sessionId: string, token: string) {
    return detailV1Session(this.persistence.snapshot(), this.endpoints, sessionId, token);
  }
  async create(token: string, unsafe: unknown) {
    const input = v1CreateSession.parse(unsafe);
    const record = await this.persistence.transaction(state => {
      const human = currentHuman(state, token, input.collectiveId);
      const memberHumanIds = [...new Set([human.humanId, ...input.memberHumanIds])];
      requireActiveMembers(state, input.collectiveId, memberHumanIds);
      const session: V1Record['session'] = {
        collectiveId: input.collectiveId, title: input.title, memberHumanIds, collapsedByHumanIds: [],
        createdByHumanId: human.humanId, sessionId: createStableId('ses_'),
        createdAt: new Date(this.now()).toISOString(), status: 'active',
      };
      return ((state.v1Sessions ??= {})[session.sessionId] = {
        session, bindings: [], messages: [], approvals: [], deliveries: [],
      });
    });
    this.changed(record.session);
    return { session: record.session };
  }

  async addMembers(sessionId: string, token: string, unsafe: unknown) {
    const { memberHumanIds } = v1AddMembers.parse(unsafe);
    const result = await this.persistence.transaction(state => {
      const { record, human } = this.humanRecord(state, sessionId, token);
      const { session } = record;
      if (human.humanId !== session.createdByHumanId) throw forbidden();
      active(record);
      requireActiveMembers(state, session.collectiveId, memberHumanIds);
      const next = [...new Set([...session.memberHumanIds, ...memberHumanIds])];
      const changed = next.length !== session.memberHumanIds.length;
      session.memberHumanIds = next;
      return { session: projectV1Session(session, human.humanId), changed };
    });
    if (result.changed) this.changed(result.session);
    return { session: result.session };
  }

  async lifecycle(sessionId: string, token: string, unsafe: unknown) {
    const { action } = v1Lifecycle.parse(unsafe);
    const result = await this.persistence.transaction(state => {
      const { record, human } = this.humanRecord(state, sessionId, token);
      const session = record.session;
      const audience = { collectiveId: session.collectiveId, memberHumanIds: [...session.memberHumanIds] };
      if (action === 'collapse' || action === 'expand') {
        session.collapsedByHumanIds = session.collapsedByHumanIds.filter(id => id !== human.humanId);
        if (action === 'collapse') session.collapsedByHumanIds.push(human.humanId);
        return { ...audience, memberHumanIds: [human.humanId] };
      }
      if (action === 'leave') {
        if (human.humanId === session.createdByHumanId) throw forbidden();
        const owned = record.bindings.filter(binding => binding.ownerHumanId === human.humanId);
        cancelV1Deliveries(record, owned.map(binding => binding.bindingId));
        record.bindings = record.bindings.filter(binding => binding.ownerHumanId !== human.humanId);
        session.memberHumanIds = session.memberHumanIds.filter(id => id !== human.humanId);
        session.collapsedByHumanIds = session.collapsedByHumanIds.filter(id => id !== human.humanId);
      } else {
        if (human.humanId !== session.createdByHumanId) throw forbidden();
        if (action === 'delete') delete state.v1Sessions?.[sessionId];
        else {
          cancelV1Deliveries(record, record.bindings.map(binding => binding.bindingId));
          session.status = 'archived';
        }
      }
      return audience;
    });
    this.changed(result);
    return { status: action };
  }
  async bind(sessionId: string, token: string, unsafe: unknown) {
    const input = v1BindCat.parse(unsafe);
    const result = await this.persistence.transaction(state => {
      const { record, human } = this.humanRecord(state, sessionId, token);
      active(record);
      const connection = state.connections[input.connectionId];
      if (!connection || connection.authorizedHumanId !== human.humanId ||
        connection.status !== 'connected' || connection.collectiveId !== record.session.collectiveId) throw forbidden();
      const cat = this.endpoints.get(input.connectionId)?.cats.find(cat => cat.catId === input.catId);
      if (!cat) throw new CollectiveServiceError('V1_CAT_UNAVAILABLE', 'Cat is unavailable on this paired Café', 404);
      const canonicalIdentity = [state.serviceInstanceId, connection.connectionId, cat.catId].join(':');
      const index = record.bindings.findIndex(binding => binding.canonicalIdentity === canonicalIdentity);
      const prior = record.bindings[index];
      const binding: V1Binding = {
        ...cat, bindingId: prior?.bindingId ?? createStableId('bind_'), sessionId, canonicalIdentity,
        authTier: input.authTier, allowedProjectPaths: input.authTier === 'delegated' ? input.allowedProjectPaths ?? [] : [],
        publicResources: prior?.publicResources,
        ownerHumanId: human.humanId, connectionId: connection.connectionId, endpointId: connection.endpointId,
        acceptsMention: true,
      };
      if (prior) {
        cancelV1Deliveries(record, [prior.bindingId]);
        record.bindings[index] = binding;
      } else record.bindings.push(binding);
      return { binding, session: record.session };
    });
    this.changed(result.session);
    return { binding: result.binding };
  }

  async publishResource(sessionId: string, bindingId: string, token: string, unsafe: unknown) {
    const { connectionId, ...resource } = v1PublishResource.parse(unsafe);
    const session = await this.persistence.transaction(state => {
      const { human } = this.endpointHuman(state, token, connectionId);
      const record = visible(state, sessionId, human.humanId);
      active(record);
      const binding = record.bindings.find(binding => binding.bindingId === bindingId);
      if (binding?.connectionId !== connectionId || binding.ownerHumanId !== human.humanId) throw forbidden();
      const resources = (binding.publicResources ??= []);
      const index = resources.findIndex(item => item.scopeId === resource.scopeId);
      if (index >= 0) resources[index] = resource;
      else {
        if (resources.length >= 25) throw new CollectiveServiceError('V1_INPUT_INVALID', 'Too many published resources', 400);
        resources.push(resource);
      }
      return record.session;
    });
    this.changed(session);
    return { resource };
  }

  async unbind(sessionId: string, bindingId: string, token: string) {
    const session = await this.persistence.transaction(state => {
      const { record, human } = this.humanRecord(state, sessionId, token);
      active(record);
      const binding = record.bindings.find(binding => binding.bindingId === bindingId);
      if (binding?.ownerHumanId !== human.humanId) throw forbidden();
      cancelV1Deliveries(record, [bindingId]);
      record.bindings = record.bindings.filter(binding => binding.bindingId !== bindingId);
      return record.session;
    });
    this.changed(session);
    return { status: 'removed' };
  }

  async send(sessionId: string, token: string, unsafe: unknown) {
    const input = v1Send.parse(unsafe);
    const result = await this.persistence.transaction(state => {
      const { record, human } = this.humanRecord(state, sessionId, token);
      active(record);
      const mentions = [...new Set(input.mentions)];
      const targets = record.bindings.filter(binding => mentions.includes(binding.canonicalIdentity));
      const memberMentions = record.session.memberHumanIds.filter(humanId => mentions.includes(humanId));
      if (targets.length + memberMentions.length !== mentions.length || (input.requestedAction && targets.length !== 1))
        throw badMember();
      if (targets.some(binding => !canMentionV1Binding(state, this.endpoints, binding)))
        throw new CollectiveServiceError('V1_CAT_UNAVAILABLE', 'The selected cat cannot currently receive Collective messages', 409);
      const event = appendV1Message(record, {
        senderType: 'human', senderId: human.humanId, senderName: human.displayName, ownerHumanId: human.humanId,
        text: input.text, mentions,
      }, this.now());
      for (const target of targets) {
        const delivery: V1Record['deliveries'][number] = {
          stage: 'queued_offline', eventId: event.eventId, bindingId: target.bindingId,
          connectionId: target.connectionId, requestedAction: input.requestedAction,
        };
        record.deliveries.push(delivery);
        if (this.endpoints.online(target.connectionId)) advanceV1Delivery(record, delivery, target);
      }
      if (targets.length) refreshV1Stages(record, event.eventId);
      return { event, session: record.session };
    });
    this.changed(result.session);
    return { event: result.event };
  }

  async decide(approvalId: string, token: string, unsafe: unknown) {
    const decision = v1Decision.parse(unsafe);
    const result = await this.persistence.transaction(state => {
      const record = Object.values(state.v1Sessions ?? {}).find(row => row.approvals.some(item => item.approvalId === approvalId));
      const approval = record?.approvals.find(item => item.approvalId === approvalId);
      if (!record || !approval) throw unavailable();
      const { human } = this.humanRecord(state, record.session.sessionId, token);
      if (human.humanId !== approval.ownerHumanId) throw forbidden();
      active(record);
      const delivery = record.deliveries.find(item => item.approvalId === approvalId);
      if (delivery?.stage !== 'awaiting_owner_approval' || approval.decision !== 'pending')
        throw new CollectiveServiceError('V1_APPROVAL_SETTLED', 'Approval is no longer pending', 409);
      approval.decision = decision;
      delivery.stage = decision === 'rejected' ? 'rejected'
        : this.endpoints.online(delivery.connectionId) ? 'executing' : 'queued_offline';
      refreshV1Stages(record, delivery.eventId);
      return { approval, session: record.session };
    });
    this.changed(result.session);
    return { approval: result.approval };
  }

  async register(token: string, unsafe: unknown) {
    const input = v1RegisterEndpoint.parse(unsafe);
    const snapshot = this.persistence.snapshot();
    const { connection, human } = this.endpointHuman(snapshot, token, input.connectionId);
    const wasOffline = !this.endpoints.online(input.connectionId);
    const cats = input.isolatedText ? input.cats : [];
    const rosterChanged = this.endpoints.register(input.connectionId, cats);
    const catIds = new Set(cats.map(cat => cat.catId));
    if (wasOffline) this.notifyExecuting(input.connectionId, snapshot);
    if (rosterChanged) this.changed({
      collectiveId: connection.collectiveId, memberHumanIds: [human.humanId],
    });
    const needsWrite = Object.values(snapshot.v1Sessions ?? {}).some(record => record.session.status === 'active' && (
      record.bindings.some(binding => binding.connectionId === input.connectionId && binding.acceptsMention !== catIds.has(binding.catId)) ||
      record.deliveries.some(delivery => delivery.stage === 'queued_offline' && delivery.connectionId === input.connectionId)));
    const collect = (state: ServiceState, advance: boolean) => {
      const { connection, human } = this.endpointHuman(state, token, input.connectionId);
      const changed: Audience[] = [], deliveries: V1Delivery[] = [];
      for (const record of Object.values(state.v1Sessions ?? {})) {
        if (record.session.collectiveId !== connection.collectiveId || record.session.status !== 'active' ||
          !record.session.memberHumanIds.includes(human.humanId)) continue;
        if (advance && reconcileV1BoundCats(record, connection.connectionId, catIds)) changed.push(record.session);
        for (const delivery of record.deliveries) {
          if (delivery.connectionId !== connection.connectionId) continue;
          const binding = record.bindings.find(item => item.bindingId === delivery.bindingId && item.ownerHumanId === human.humanId);
          if (!binding || !catIds.has(binding.catId)) continue;
          if (advance && delivery.stage === 'queued_offline') {
            advanceV1Delivery(record, delivery, binding);
            changed.push(record.session);
          }
          if (delivery.stage === 'executing') deliveries.push(projectV1Delivery(record, delivery, binding));
        }
      }
      return { changed, deliveries };
    };
    const result = needsWrite ? await this.persistence.transaction(state => collect(state, true)) : collect(snapshot, false);
    for (const audience of result.changed) this.changed(audience);
    return { deliveries: result.deliveries };
  }

  async finish(sessionId: string, token: string, unsafe: unknown) {
    const input = v1FinishRequest.parse(unsafe);
    const session = await this.persistence.transaction(state => {
      const { human } = this.endpointHuman(state, token, input.connectionId);
      const record = visible(state, sessionId, human.humanId);
      active(record);
      const delivery = record.deliveries.find(item => item.eventId === input.eventId && item.bindingId === input.bindingId);
      const binding = record.bindings.find(item => item.bindingId === input.bindingId);
      if (delivery?.connectionId !== input.connectionId || binding?.ownerHumanId !== human.humanId) throw forbidden();
      if (delivery.stage !== 'executing') return undefined;
      delivery.stage = input.result;
      refreshV1Stages(record, input.eventId);
      if (input.result === 'done') appendV1Message(record, {
        senderType: 'cat', senderId: binding.canonicalIdentity, senderName: binding.catName, ownerHumanId: human.humanId,
        text: input.text, mentions: [], replyToEventId: input.eventId,
      }, this.now());
      return record.session;
    });
    if (session) this.changed(session);
    return { status: session ? input.result : 'already_settled' };
  }
  targets(connectionId: string, token: string) {
    const state = this.persistence.snapshot();
    const { connection, human } = this.endpointHuman(state, token, connectionId);
    return listV1ReturnTargets(state, connection, human.humanId);
  }

  async share(sessionId: string, token: string, unsafe: unknown) {
    const { connectionId, artifact } = v1WorkRequest.parse(unsafe);
    const result = await this.persistence.transaction(state => {
      const { connection, human } = this.endpointHuman(state, token, connectionId);
      const record = visible(state, sessionId, human.humanId);
      if (record.session.collectiveId !== connection.collectiveId) throw unavailable();
      active(record);
      const workId = createStableId('work_');
      const event = appendV1Message(record, {
        senderType: 'human', senderId: human.humanId, senderName: human.displayName, ownerHumanId: human.humanId,
        text: '', mentions: [], workAttachmentId: workId, workAttachment: { ...artifact, workId },
      }, this.now());
      return { event, session: record.session };
    });
    this.changed(result.session);
    return { event: result.event };
  }

  private humanRecord(state: MutableServiceState, sessionId: string, token: string) {
    const record = visible(state, sessionId);
    const human = currentHuman(state, token, record.session.collectiveId);
    visible(state, sessionId, human.humanId);
    return { record, human };
  }
  private endpointHuman(state: ServiceState, token: string, connectionId: string) {
    const connection = requireConnection(state, token, connectionId);
    return { connection, human: requireAuthorizedHuman(state, connection) };
  }
}
