import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startCollectiveServer } from '../http-server.js';
import { SERVICE_STATE_FILE } from '../persistence.js';
import { CollectiveServiceStore } from '../store.js';

it('enrolls with one-use invitations and revokes the member credential', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collective-invite-auth-'));
  const origin = 'https://collective.example.test';
  const bootstrapLinkPath = join(directory, 'owner-bootstrap.url');
  const { store, bootstrapSecret } = await CollectiveServiceStore.open({ dataDirectory: directory, humanAuthProviderIds: ['invite'] });
  await writeFile(bootstrapLinkPath, 'fixture', { mode: 0o600 });
  const server = await startCollectiveServer({ store, port: 0, publicUrl: origin, bootstrapLinkPath });
  const post = (path: string, body: object, token?: string, from = origin) => fetch(server.url + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { origin: from, 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
  });
  const me = (token: string) => fetch(server.url + '/api/me', { headers: { authorization: 'Bearer ' + token } });
  try {
    expect(await fetch(server.url + '/api/auth/providers').then((reply) => reply.json())).toEqual({
      providers: [{ id: 'invite', ready: true, setupSupported: false }],
    });
    const setup = { secret: bootstrapSecret, displayName: 'Owner', collectiveName: 'Fixture group' };
    expect((await post('/api/auth/invite/setup', setup, undefined, 'https://foreign.test')).status).toBe(403);
    expect((await post('/api/auth/invite/setup', { ...setup, handle: 'unexpected' })).status).toBe(400);
    const enrolled = await post('/api/auth/invite/setup', setup);
    expect(enrolled.status).toBe(201);
    expect(enrolled.headers.get('cache-control')).toBe('no-store');
    const owner = await enrolled.json();
    expect(owner).toEqual({ completed: true, sessionToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), collectiveId: expect.stringMatching(/^col_/u) });
    await expect(readFile(bootstrapLinkPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await post('/api/auth/invite/setup', setup)).status).toBe(409);
    const { collectiveId } = owner;
    const ownerProfile = await me(owner.sessionToken).then((reply) => reply.json());
    expect(ownerProfile.collectives).toEqual([expect.objectContaining({ collectiveId, name: 'Fixture group' })]);
    const { inviteToken } = await post('/api/invites', { collectiveId }, owner.sessionToken).then((reply) => reply.json());
    const invitation = { inviteToken, displayName: 'Member' };
    const [first, second] = await Promise.all([post('/api/auth/invite/redeem', invitation), post('/api/auth/invite/redeem', invitation)]);
    expect([first.status, second.status].sort()).toEqual([201, 401]);
    const member = await (first.status === 201 ? first : second).json();
    expect(member.collectiveId).toBe(collectiveId);
    const profile = await me(member.sessionToken).then((reply) => reply.json());
    expect(profile.auth.provider).toBe('invite');
    const bytes = await readFile(join(directory, SERVICE_STATE_FILE), 'utf8');
    expect(bytes).not.toContain(member.sessionToken);
    expect(bytes).toContain(createHash('sha256').update(member.sessionToken).digest('hex'));
    const revoke = { collectiveId, humanId: profile.human.humanId };
    expect((await post('/api/auth/invite/revoke', revoke, member.sessionToken)).status).toBe(403);
    expect((await post('/api/auth/invite/revoke', revoke, owner.sessionToken)).status).toBe(200);
    expect((await me(member.sessionToken)).status).toBe(401);
    const invalid = { inviteToken: 'invalid-fixture', displayName: 'Member' };
    const attempts = await Promise.all(Array.from({ length: 9 }, () => post('/api/auth/invite/redeem', invalid)));
    expect(attempts.some((reply) => reply.status === 429)).toBe(true);
  } finally {
    await server.close();
    await rm(directory, { recursive: true });
  }
});
