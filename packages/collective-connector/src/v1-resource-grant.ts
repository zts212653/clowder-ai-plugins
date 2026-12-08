import { createHash } from 'node:crypto';
import { extname, posix, win32 } from 'node:path';
import { z } from 'zod';
import type { FeatureContext } from '@clowder-ai/plugin-sdk';
import { v1Id, v1ResourceDisplayName, v1ScopeId, type V1Delivery } from './business/service/v1-model.js';
const markdown = z.string().trim().min(1).max(500).refine(value =>
  !posix.isAbsolute(value) && !win32.isAbsolute(value) && !value.includes(':') &&
  !value.replaceAll('\\', '/').split('/').includes('..') &&
  ['.md', '.markdown'].includes(extname(value).toLowerCase()),
);
export const v1GrantInput = z.object({
  connectionId: v1Id, sessionId: v1Id, bindingId: v1Id, catId: v1Id, scopeId: v1ScopeId,
  worktreeId: v1Id, path: markdown, displayName: v1ResourceDisplayName.optional(),
}).strict();
const snapshot = z.object({ text: z.string().min(1).max(16_000), revision: v1Id }).strict();
const storedGrant = v1GrantInput.extend({ ownerUserId: v1Id, snapshot });

export function createV1ResourceGrants(storage: Pick<FeatureContext['storage'], 'get' | 'set'>) {
  const key = (connectionId: string, sessionId: string, bindingId: string, scope: string) =>
    'collective.v1.resource.' + createHash('sha256').update(JSON.stringify([connectionId, sessionId, bindingId, scope])).digest('hex');
  return {
    async grant(input: z.infer<typeof v1GrantInput>, ownerUserId: string, content: z.infer<typeof snapshot>) {
      await storage.set(key(input.connectionId, input.sessionId, input.bindingId, input.scopeId), {
        ...input, ownerUserId, snapshot: snapshot.parse(content),
      });
    },
    async read(connectionId: string, delivery: V1Delivery) {
      const scope = delivery.requestedAction?.targetResource;
      if (!scope || !v1ScopeId.safeParse(scope).success || delivery.authTier === 'chat_only' ||
        (!delivery.approvedOnce && (delivery.authTier !== 'delegated' || !delivery.allowedProjectPaths.includes(scope)))) return;
      const record = await storage.get(key(connectionId, delivery.sessionId, delivery.bindingId, scope));
      const parsed = storedGrant.safeParse(record?.value);
      if (parsed.success && parsed.data.catId === delivery.catId) return parsed.data;
    },
  };
}
