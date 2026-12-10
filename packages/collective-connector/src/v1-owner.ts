import { z } from 'zod';
import type { PluginActionHandler, PluginOwnerHttpContext } from '@clowder-ai/plugin-sdk';
import type { CollectiveConnector } from './business/connector/connector.js';
import { richBlockSchema } from './business/contracts/schemas/rich-block.schema.js';
import { v1Artifact, v1Delivery, v1Id } from './business/service/v1-model.js';
import { createV1SessionCustody } from './v1-session-custody.js';
import type { V1Host } from './v1-host.js';
import { v1GrantInput, type createV1ResourceGrants } from './v1-resource-grant.js';

const request = z.object({
  request: z.object({
    method: z.enum(['GET', 'POST', 'DELETE']), path: z.string(), body: z.unknown(), query: z.unknown(),
    principal: z.object({ kind: z.literal('owner'), id: v1Id }),
  }),
});
const selection = z.object({
  connectionId: v1Id, sessionId: v1Id, threadId: v1Id, messageId: v1Id, blockId: v1Id.optional(),
}).strict();
const targets = z.object({
  targets: z.array(z.object({ connectionId: v1Id, sessionId: v1Id, title: z.string() }).strict()),
}).strict();

export function v1ReturnActions(options: {
  readonly connector: Pick<CollectiveConnector, 'listConnections' | 'getV1Owner' | 'requestV1'>;
  readonly assertActive: () => void;
  readonly host?: V1Host;
  readonly resourceGrants: ReturnType<typeof createV1ResourceGrants>;
  readonly sessionCustody?: { directory: string; serviceOrigin: string };
}): Record<string, PluginActionHandler> {
  const custody = options.sessionCustody && createV1SessionCustody(
    options.sessionCustody.directory, options.sessionCustody.serviceOrigin,
  );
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
      if (received.path === 'v1/session' && custody) {
        const identity = caller.requestIdentity;
        if (identity?.contributionId !== 'collective-v1-session' || identity.method !== received.method ||
            identity.declaredPath !== received.path || identity.path !== received.path ||
            identity.userId !== caller.userId || identity.pluginInstanceId !== caller.pluginInstanceId)
          return response(403, { error: 'The Collective credential request is unavailable' });
        return custody(received.method, caller.userId, received.method === 'POST' ? received.body : received.query,
          () => current(caller));
      }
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
        if (!options.host?.workspaceRead) return response(409, { error: '此 Host 尚不支持读取工作区资料。' });
        const resource = await options.host.workspaceRead.readText({ worktreeId: grant.worktreeId, path: grant.path, maxBytes: 16_000 }, caller.signal);
        if (resource.status !== 'available' || !resource.text || Buffer.byteLength(resource.text) > 16_000)
          return response(422, { error: '所选 Markdown 摘要不可读取，请检查工作区和相对路径。' });
        await current(caller);
        if (grant.displayName) {
          await options.connector.requestV1(
            grant.connectionId,
            '/sessions/' + encodeURIComponent(grant.sessionId) + '/cats/' + encodeURIComponent(grant.bindingId) + '/resources',
            { scopeId: grant.scopeId, displayName: grant.displayName },
            caller.userId,
          );
          await current(caller);
        }
        await options.resourceGrants.grant(grant, caller.userId, { text: resource.text, revision: resource.revision });
        await current(caller);
        return response(200, { status: 'registered', scopeId: grant.scopeId });
      }
      if (received.method === 'POST' && received.path === 'v1/return-artifact') {
        if (!options.host?.threads || !options.host.messaging)
          return response(409, { error: 'Collective artifact return is unavailable on this Host' });
        const identity = caller.requestIdentity;
        if (identity?.method !== 'POST' || identity.contributionId !== 'collective-v1-return-artifact' ||
            identity.declaredPath !== received.path || identity.path !== received.path) {
          return response(403, { error: 'The work selection does not match the owner request' });
        }
        const parsed = selection.safeParse(received.body);
        if (!parsed.success) return response(400, { error: 'Invalid work selection' });
        const { connectionId, sessionId, threadId, messageId, blockId } = parsed.data;
        if (options.connector.getV1Owner(connectionId) !== caller.userId)
          return response(403, { error: 'This paired Café is owned by another user' });
        const thread = await options.host.threads.get(threadId);
        if (thread?.id !== threadId || (thread.createdBy !== caller.userId && thread.createdBy !== 'system'))
          return response(403, { error: 'The work thread is unavailable' });
        await current(caller);
        const message = await options.host.messaging.get(messageId);
        if (message?.id !== messageId || message.threadId !== threadId || message.userId !== caller.userId)
          return response(403, { error: 'The work message is unavailable' });
        let artifact: z.infer<typeof v1Artifact>;
        if (blockId === undefined) artifact = { format: 'markdown', title: 'Markdown', content: message.content };
        else {
          const block = message.extra?.rich?.blocks.map(value => richBlockSchema.safeParse(value))
            .find(value => value.success && value.data.id === blockId);
          if (!block?.success) return response(422, { error: 'The selected work block is unavailable' });
          if (block.data.kind === 'html_widget') {
            artifact = { format: 'html', title: block.data.title || 'HTML', content: block.data.html };
          } else if (block.data.kind === 'diff') {
            const title = block.data.filePath.split(/[\\/]/).at(-1) || 'PR Diff';
            artifact = { format: 'pr_diff', title, content: block.data.diff };
          } else return response(422, { error: 'The selected work block is unavailable' });
        }
        const work = v1Artifact.safeParse({ ...artifact, sourceThreadLabel: '我的 Café' });
        if (!work.success) return response(400, { error: 'Invalid work content' });
        await current(caller);
        const result = await options.connector.requestV1(
          connectionId, '/sessions/' + encodeURIComponent(sessionId) + '/works', { artifact: work.data }, caller.userId,
        );
        await current(caller);
        return response(201, result);
      }
      return response(404, { error: 'Collective owner route is unavailable' });
    },
  };
}

export const endpointDeliveries = z.object({ deliveries: z.array(v1Delivery) }).strict();
