import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isMissingFile, readPrivateRegularFile, writePrivateDocument } from './business/connector/persistence.js';
import { establishPrivateDirectoryAccess } from './private-path-access.js';

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const coordinates = z.object({ serviceOrigin: z.string().max(512) }).strict();
const registration = coordinates.extend({ sessionToken: token });

export function createV1SessionCustody(dataDirectory: string, configuredOrigin: string) {
  const directory = join(dataDirectory, 'member-sessions');
  let privatePath: ReturnType<typeof establishPrivateDirectoryAccess> | undefined;
  const response = (status: number, body: unknown) => ({
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body,
  });
  return async (method: 'GET' | 'POST' | 'DELETE', userId: string, value: unknown, current: () => Promise<void>) => {
    let sessionToken: string | undefined;
    if (method !== 'GET') {
      const parsed = method === 'POST' ? registration.safeParse(value) : coordinates
        .transform((input) => ({ ...input, sessionToken: undefined })).safeParse(value);
      if (!parsed.success) return response(400, { error: 'Invalid Collective credential request' });
      if (parsed.data.serviceOrigin !== configuredOrigin)
        return response(403, { error: 'This service is not configured for this Café' });
      sessionToken = parsed.data.sessionToken;
    }
    privatePath ??= mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() => establishPrivateDirectoryAccess(directory)).catch((error: unknown) => {
        privatePath = undefined;
        throw error;
      });
    const boundary = await privatePath;
    await current();
    const key = createHash('sha256').update(JSON.stringify([userId, configuredOrigin])).digest('hex');
    const path = join(directory, key);
    if (method === 'DELETE') {
      await rm(path, { force: true });
      return response(200, { cleared: true });
    }
    if (sessionToken !== undefined) {
      await writePrivateDocument(path, sessionToken, boundary, current);
      return response(200, { saved: true });
    }
    const stored = await readPrivateRegularFile(path, boundary).catch((error: unknown) => {
      if (isMissingFile(error)) return null;
      throw error;
    });
    await current();
    return response(200, { serviceOrigin: configuredOrigin, sessionToken: stored && token.parse(stored.toString('utf8')) });
  };
}
