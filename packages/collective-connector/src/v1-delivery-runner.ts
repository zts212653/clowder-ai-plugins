import type { CollectiveConnector } from './business/connector/connector.js';
import { v1RedisConfigurationStatus, type V1Cat, type V1Delivery } from './business/service/v1-model.js';
import { endpointDeliveries, type V1ArtifactOwner } from './v1-owner.js';
import type { createV1ResourceGrants } from './v1-resource-grant.js';

export function createV1DeliveryRunner(
  connector: Pick<CollectiveConnector, 'requestV1' | 'getHostRoute' | 'watchV1'>,
  owner: V1ArtifactOwner | undefined,
  resourceGrants: ReturnType<typeof createV1ResourceGrants>,
  signal: AbortSignal,
) {
  const inFlight = new Map<string, Promise<void>>();
  const watches = new Map<string, Promise<void>>();
  const rosters = new Map<string, readonly V1Cat[]>();
  const refreshing = new Map<string, Promise<void>>();
  async function execute(connectionId: string, delivery: V1Delivery) {
    signal.throwIfAborted();
    const { sessionId, eventId, bindingId, catId, context, text, requestedAction } = delivery;
    const statusRequested = requestedAction?.targetResource === v1RedisConfigurationStatus;
    const statusApproved = statusRequested && delivery.approvedOnce && delivery.authTier !== 'chat_only';
    const grant = requestedAction && !statusRequested ? await resourceGrants.read(connectionId, delivery) : undefined;
    const currentOwner = (grant || statusApproved) && (await connector.getHostRoute(connectionId))?.localOwnerUserId;
    const localResource = currentOwner && statusApproved
      ? { ownerUserId: currentOwner, kind: v1RedisConfigurationStatus } as const
      : grant && grant.ownerUserId === currentOwner
        ? { ownerUserId: grant.ownerUserId, worktreeId: grant.worktreeId, path: grant.path } : undefined;
    const summary = localResource ? await owner?.readSessionResource?.(localResource, signal) : undefined;
    signal.throwIfAborted();
    const projected = summary?.status === 'available'
      ? [...context.slice(-15), { senderName: 'Owner-approved project summary', text: summary.text }] : context;
    const action = !requestedAction || summary?.status === 'available'
      ? await owner?.answerSessionMessage?.({ catId, text, context: projected }, signal)
      : undefined;
    signal.throwIfAborted();
    const answer = action?.status === 'answered' ? action.text.trim().slice(0, 16_000) : '';
    const result = answer ? { result: 'done', text: answer } : { result: 'rejected' };
    await connector.requestV1(connectionId, '/sessions/' + encodeURIComponent(sessionId) + '/deliveries', {
      eventId, bindingId, ...result,
    });
  }
  async function refresh(connectionId: string) {
    if (signal.aborted || refreshing.has(connectionId)) return;
    const task = connector.requestV1(connectionId, '/endpoints/register', { cats: rosters.get(connectionId) })
      .then(value => {
        const next = endpointDeliveries.parse(value).deliveries[0];
        if (next && !signal.aborted && !inFlight.has(connectionId)) {
          inFlight.set(connectionId, execute(connectionId, next).catch(() => undefined).finally(() => {
            inFlight.delete(connectionId);
          }));
        }
        if (!signal.aborted && !watches.has(connectionId)) {
          const watch = connector.watchV1(connectionId, signal, () => { void refresh(connectionId); })
            .catch(() => undefined).finally(() => { watches.delete(connectionId); });
          watches.set(connectionId, watch);
        }
      }).catch(() => undefined).finally(() => { refreshing.delete(connectionId); });
    refreshing.set(connectionId, task);
    await task;
  }
  return {
    sync(connectionId: string, cats: readonly V1Cat[]) {
      rosters.set(connectionId, cats);
      return refresh(connectionId);
    },
    async close() {
      await Promise.all([...watches.values(), ...refreshing.values(), ...inFlight.values()]);
    },
  };
}
