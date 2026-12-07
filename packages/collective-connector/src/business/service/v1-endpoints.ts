import { isDeepStrictEqual } from 'node:util';
import type { ServiceState } from './state.js';
import { cancelV1Deliveries, refreshV1Stages } from './v1-delivery.js';
import type { V1Binding, V1Cat, V1Record } from './v1-model.js';

const PRESENCE_MS = 7_000;
export function reconcileV1BoundCats(record: V1Record, connectionId: string, catIds: ReadonlySet<string>) {
  const changed = record.bindings.filter(binding =>
    binding.connectionId === connectionId && binding.acceptsMention !== catIds.has(binding.catId),
  );
  for (const binding of changed) binding.acceptsMention = catIds.has(binding.catId);
  cancelV1Deliveries(record, changed.filter(binding => !binding.acceptsMention).map(binding => binding.bindingId), 'unavailable');
  return changed.length > 0;
}

export class V1EndpointPresence {
  private readonly endpoints = new Map<string, { cats: readonly V1Cat[]; lastSeen: number; timeout: ReturnType<typeof setTimeout> }>();

  constructor(private readonly now: () => number, private readonly expired: (connectionId: string) => void) {}

  get(connectionId: string) { return this.endpoints.get(connectionId); }

  online(connectionId: string) {
    const endpoint = this.get(connectionId);
    return !!endpoint && this.now() - endpoint.lastSeen < PRESENCE_MS;
  }

  register(connectionId: string, cats: readonly V1Cat[]) {
    const before = this.get(connectionId);
    const changed = !this.online(connectionId) || !isDeepStrictEqual(before?.cats, cats);
    if (before) clearTimeout(before.timeout);
    const timeout = setTimeout(() => this.expired(connectionId), PRESENCE_MS);
    timeout.unref();
    this.endpoints.set(connectionId, { cats, lastSeen: this.now(), timeout });
    return changed;
  }

  close() {
    for (const endpoint of this.endpoints.values()) clearTimeout(endpoint.timeout);
    this.endpoints.clear();
  }
}

export function canMentionV1Binding(state: ServiceState, endpoints: V1EndpointPresence, binding: V1Binding) {
  return state.connections[binding.connectionId]?.status === 'connected' &&
    (endpoints.get(binding.connectionId)?.cats.some(cat => cat.catId === binding.catId) ?? binding.acceptsMention === true);
}

export function projectV1Presence(record: V1Record, endpoints: V1EndpointPresence) {
  const changed = new Set<string>();
  for (const delivery of record.deliveries) {
    if (delivery.stage === 'executing' && !endpoints.online(delivery.connectionId)) {
      delivery.stage = 'queued_offline';
      changed.add(delivery.eventId);
    }
  }
  for (const eventId of changed) refreshV1Stages(record, eventId);
  return record.messages;
}
