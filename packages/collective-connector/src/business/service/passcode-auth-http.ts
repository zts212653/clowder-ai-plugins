import { rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { forbiddenOrigin, requireFields, setHumanAuthCompletionCookie, writeJson } from './http-transport.js';
import type { PasscodeAuthRequest } from './identity-store.js';
import type { CollectiveServiceStore } from './store.js';

export async function routePasscodePost(
  store: CollectiveServiceStore,
  serviceOrigin: string,
  bootstrapLinkPath: string | undefined,
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
  body: Record<string, unknown>,
): Promise<boolean> {
  const kind = pathname.split('/').at(-1);
  if ((kind !== 'setup' && kind !== 'redeem' && kind !== 'login') || pathname !== `/api/auth/passcode/${kind}`)
    return false;
  if (request.headers.origin !== serviceOrigin) forbiddenOrigin();
  const credentials = requireFields(body, ['handle', 'passcode']);
  const input: PasscodeAuthRequest = kind === 'login' ? { kind, ...credentials } : kind === 'setup'
    ? { kind, ...credentials, ...requireFields(body, ['displayName', 'secret']) }
    : { kind, ...credentials, ...requireFields(body, ['displayName', 'inviteToken']) };
  const completion = await store.completePasscodeAuth(input, request.socket.remoteAddress ?? 'unknown');
  if (kind === 'setup' && bootstrapLinkPath) await rm(bootstrapLinkPath, { force: true }).catch(() => undefined);
  setHumanAuthCompletionCookie(response, completion.completionToken, new URL(serviceOrigin).protocol === 'https:');
  writeJson(response, kind === 'login' ? 200 : 201, { completed: true });
  return true;
}
