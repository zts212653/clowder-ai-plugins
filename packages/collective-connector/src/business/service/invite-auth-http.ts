import { rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { forbiddenOrigin, requireBearer, writeJson } from './http-transport.js';
import type { CollectiveServiceStore } from './store.js';

const secret = z.string().min(1).max(256);
const label = z.string().trim().min(1).max(160);
const setup = z.object({ secret, displayName: label, collectiveName: label.optional() }).strict();
const redeem = z.object({ inviteToken: secret, displayName: label }).strict();
const revoke = z.object({ collectiveId: label, humanId: label }).strict();

export async function routeInvitationPost(
  store: CollectiveServiceStore,
  serviceOrigin: string,
  bootstrapLinkPath: string | undefined,
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
  body: Record<string, unknown>,
): Promise<boolean> {
  const kind = pathname.split('/').at(-1);
  if ((kind !== 'setup' && kind !== 'redeem' && kind !== 'revoke') || pathname !== `/api/auth/invite/${kind}`) return false;
  response.setHeader('cache-control', 'no-store');
  if (request.headers.origin !== serviceOrigin) forbiddenOrigin();
  const fields = (kind === 'setup' ? setup : kind === 'redeem' ? redeem : revoke).safeParse(body);
  if (!fields.success) {
    writeJson(response, 400, { error: { code: 'INVALID_REQUEST', message: 'Invalid invitation request' } });
    return true;
  }
  if ('humanId' in fields.data) {
    writeJson(response, 200, await store.revokeInvitationSessions({ ...fields.data, sessionToken: requireBearer(request) }));
    return true;
  }
  const result = await store.completeInvitationAuth(
    'secret' in fields.data ? { kind: 'setup', ...fields.data } : { kind: 'redeem', ...fields.data },
    request.socket.remoteAddress ?? 'unknown',
  );
  if (kind === 'setup' && bootstrapLinkPath) await rm(bootstrapLinkPath, { force: true }).catch(() => undefined);
  writeJson(response, 201, result);
  return true;
}
