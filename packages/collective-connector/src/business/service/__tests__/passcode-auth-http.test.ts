import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startCollectiveServer } from '../http-server.js';
import { SERVICE_STATE_FILE } from '../persistence.js';
import { CollectiveServiceStore } from '../store.js';

it('enrolls bootstrap and invited Humans with the shared session and pairing exchange', async () => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'passcode-auth-http-'));
  const publicUrl = 'https://teams.example.test';
  const hostOrigin = 'http://127.0.0.1:5274';
  const secret = () => randomBytes(20).toString('base64url');
  const ownerPasscode = secret();
  const memberPasscode = secret();
  const opened = await CollectiveServiceStore.open({ dataDirectory, humanAuthProviderIds: ['passcode'] });
  let server = await startCollectiveServer({ store: opened.store, port: 0, publicUrl, allowedHostOrigins: [hostOrigin] });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(server.url + path, {
    method: 'POST', headers: { origin: publicUrl, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  async function exchange(completion: Response, status: number) {
    expect(completion.status).toBe(status);
    const direct = await completion.json();
    expect(direct).toEqual(expect.objectContaining({ completed: true, sessionToken: expect.any(String) }));
    expect(completion.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(server.url + '/api/me', {
      headers: { authorization: `Bearer ${direct.sessionToken}` },
    })).status).toBe(200);
    const cookie = completion.headers.getSetCookie()[0];
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Secure');
    const transport = { cookie: cookie!.split(';', 1)[0]! };
    const result = await post('/api/auth/completions/exchange', {}, transport);
    expect(result.status).toBe(200);
    expect((await post('/api/auth/completions/exchange', {}, transport)).status).toBe(409);
    const legacy = await result.json();
    expect(legacy.collectiveId).toBe(direct.collectiveId ?? undefined);
    return { ...legacy, sessionToken: direct.sessionToken };
  }
  try {
    const discovery = await fetch(server.url + '/api/auth/providers').then(response => response.json());
    expect(discovery.providers).toEqual([{ id: 'passcode', ready: true, setupSupported: false }]);
    expect((await post('/api/auth/github/begin', { intent: 'login' })).status).toBe(503);
    const setup = { secret: opened.bootstrapSecret, displayName: '管理员', handle: 'FixtureAdmin', passcode: ownerPasscode };
    expect((await post('/api/auth/passcode/setup', setup, { origin: hostOrigin })).status).toBe(403);
    const owner = await exchange(await post('/api/auth/passcode/setup', setup), 201);
    expect((await post('/api/auth/passcode/setup', setup)).status).toBe(409);
    const ownerBearer = { authorization: `Bearer ${owner.sessionToken}` };
    const collectiveResponse = await post('/api/collectives', { name: '口令验收群' }, ownerBearer);
    expect(collectiveResponse.status).toBe(201);
    const { collectiveId } = await collectiveResponse.json();
    const inviteResponse = await post('/api/invites', { collectiveId }, ownerBearer);
    expect(inviteResponse.status).toBe(201);
    const { inviteToken } = await inviteResponse.json();
    const registration = { inviteToken, displayName: '受邀成员', handle: 'fixture-member', passcode: memberPasscode };
    const member = await exchange(await post('/api/auth/passcode/redeem', registration), 201);
    expect(member.collectiveId).toBe(collectiveId);
    expect((await post('/api/auth/passcode/redeem', registration)).status).toBe(401);
    expect((await post('/api/pairing-intents', { collectiveId, hostOrigin, nonce: secret() }, {
      authorization: `Bearer ${member.sessionToken}`,
    })).status).toBe(201);
    const bytes = await readFile(join(dataDirectory, SERVICE_STATE_FILE), 'utf8');
    expect(bytes).not.toContain(ownerPasscode);
    expect(bytes).not.toContain(memberPasscode);
    const bindings = Object.values(JSON.parse(bytes).humanAuthBindings) as { passcode?: { salt: string; digest: string } }[];
    expect(bindings.map(({ passcode }) => passcode?.salt)).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)]);
    expect(new Set(bindings.map(({ passcode }) => passcode?.salt)).size).toBe(2);
    await server.close();
    const restarted = await CollectiveServiceStore.open({ dataDirectory, humanAuthProviderIds: ['passcode'] });
    server = await startCollectiveServer({ store: restarted.store, port: 0, publicUrl });
    const relogged = await exchange(await post('/api/auth/passcode/login', {
      handle: 'FIXTURE-MEMBER', passcode: memberPasscode,
    }), 200);
    expect(relogged.human.humanId).toBe(member.human.humanId);
    const wrong = { handle: 'fixture-member', passcode: secret() };
    const missing = await post('/api/auth/passcode/login', { ...wrong, handle: 'missing-account' });
    const incorrect = await post('/api/auth/passcode/login', wrong);
    expect(incorrect.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual(await incorrect.json());
    const failures = await Promise.all(Array.from({ length: 8 }, () => post('/api/auth/passcode/login', wrong)));
    expect(failures.some(response => response.status === 429)).toBe(true);
    const badInvite = { ...registration, inviteToken: secret() };
    const redemptions = await Promise.all(Array.from({ length: 10 }, () => post('/api/auth/passcode/redeem', badInvite)));
    expect(redemptions.some(response => response.status === 429)).toBe(true);
  } finally {
    await server.close();
    await rm(dataDirectory, { recursive: true });
  }
}, 20_000);
