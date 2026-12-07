import { z } from 'zod';
import type { PluginActionHandler, PluginOwnerHttpContext } from '@clowder-ai/plugin-sdk';
import type { CollectiveConnector } from './business/connector/connector.js';
import { v1Artifact, v1Delivery, v1Id, type V1Delivery } from './business/service/v1-model.js';
import { v1GrantInput, type createV1ResourceGrants } from './v1-resource-grant.js';

const request = z.object({
  request: z.object({
    method: z.enum(['GET', 'POST']), path: z.string(), rawBody: z.unknown(), body: z.unknown(),
    principal: z.object({ kind: z.literal('owner'), id: v1Id }),
  }),
});
const share = z.object({ connectionId: v1Id, sessionId: v1Id, artifact: v1Artifact }).strict();
const targets = z.object({
  targets: z.array(z.object({ connectionId: v1Id, sessionId: v1Id, title: z.string() }).strict()),
}).strict();

export interface V1ArtifactOwner {
  prepareSessionReturn?(rawBody: Uint8Array | string): Promise<unknown>;
  listSessionAnswerCatIds?(): Promise<readonly string[]>;
  readSessionResource?(
    input: { ownerUserId: string } & ({ worktreeId: string; path: string } | { kind: 'redis_configuration_status' }),
    signal?: AbortSignal,
  ): Promise<{ status: 'available'; text: string } | { status: 'unavailable' }>;
  answerSessionMessage?(
    input: Pick<V1Delivery, 'catId' | 'text' | 'context'>,
    signal?: AbortSignal,
  ): Promise<{ status: 'answered'; text: string } | { status: 'unavailable' }>;
}

export function v1ReturnActions(options: {
  readonly connector: Pick<CollectiveConnector, 'listConnections' | 'getV1Owner' | 'requestV1'>;
  readonly assertActive: () => void;
  readonly artifactOwner?: V1ArtifactOwner;
  readonly resourceGrants: ReturnType<typeof createV1ResourceGrants>;
}): Record<string, PluginActionHandler> {
  return {
    'collective.v1.owner.http': async (input, native, caller) => {
      const { request: received } = request.parse(input);
      if (native || caller?.kind !== 'owner-http-request' || caller.userId !== received.principal.id ||
        caller.operation !== (received.method === 'GET' ? 'read' : 'write'))
        throw new Error('An authenticated owner request is required');
      const current = async (owner: PluginOwnerHttpContext) => {
        owner.signal.throwIfAborted();
        await owner.assertCurrent();
        options.assertActive();
      };
      const response = (status: number, body: unknown) => ({
        status, headers: { 'content-type': 'application/json' }, body,
      });
      await current(caller);
      if (received.method === 'GET' && received.path === 'v1/return-targets') {
        const active = await options.connector.listConnections();
        const found = [];
        for (const connection of active) {
          if (options.connector.getV1Owner(connection.connectionId) !== caller.userId) continue;
          await current(caller);
          const result = targets.parse(await options.connector.requestV1(
            connection.connectionId, '/endpoints/return-targets', {}, caller.userId,
          ));
          found.push(...result.targets);
        }
        await current(caller);
        return response(200, { targets: found });
      }
      if (received.method === 'POST' && received.path === 'v1/resource-grant') {
        const parsed = v1GrantInput.safeParse(received.body);
        if (!parsed.success) return response(400, { error: 'Choose a relative Markdown path and a public name without path characters' });
        const grant = parsed.data;
        if (options.connector.getV1Owner(grant.connectionId) !== caller.userId)
          return response(403, { error: 'This paired Café is owned by another user' });
        await current(caller);
        if (grant.displayName) {
          const resource = await options.artifactOwner?.readSessionResource?.(
            { ownerUserId: caller.userId, worktreeId: grant.worktreeId, path: grant.path },
            caller.signal,
          );
          if (resource?.status !== 'available') return response(422, { error: '所选 Markdown 摘要不可读取，请检查工作区和相对路径。' });
          await current(caller);
          await options.connector.requestV1(
            grant.connectionId,
            '/sessions/' + encodeURIComponent(grant.sessionId) + '/cats/' + encodeURIComponent(grant.bindingId) + '/resources',
            { scopeId: grant.scopeId, displayName: grant.displayName },
            caller.userId,
          );
          await current(caller);
        }
        await options.resourceGrants.grant(grant, caller.userId);
        await current(caller);
        return response(200, { status: 'registered', scopeId: grant.scopeId });
      }
      if (received.method === 'POST' && received.path === 'v1/return-artifact') {
        if (!options.artifactOwner?.prepareSessionReturn || (typeof received.rawBody !== 'string' && !(received.rawBody instanceof Uint8Array))) {
          return response(409, { error: 'Collective artifact return is unavailable on this Host' });
        }
        const { connectionId, sessionId, artifact } = share.parse(
          await options.artifactOwner.prepareSessionReturn(received.rawBody),
        );
        await current(caller);
        const result = await options.connector.requestV1(
          connectionId, '/sessions/' + encodeURIComponent(sessionId) + '/works', { artifact }, caller.userId,
        );
        await current(caller);
        return response(201, result);
      }
      return response(404, { error: 'Collective owner route is unavailable' });
    },
  };
}

export const endpointDeliveries = z.object({ deliveries: z.array(v1Delivery) }).strict();
