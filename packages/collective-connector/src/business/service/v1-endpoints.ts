import { isDeepStrictEqual } from 'node:util';
import { refreshV1Stages } from './v1-delivery.js';
import type { V1Cat, V1Record } from './v1-model.js';

const PRESENCE_MS = 7_000;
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
