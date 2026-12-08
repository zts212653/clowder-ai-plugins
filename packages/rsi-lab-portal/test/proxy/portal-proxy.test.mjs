import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { startPortalProxy } from '../../src/proxy/index.ts';

const hostOrigin = 'https://clowder.example.test';
const token = 'lab_tok_fixture_portal';
const session = 'fixture-session';

function frameHeaders(parentOrigin) {
  return { 'sec-fetch-dest': 'iframe', referer: parentOrigin + '/' };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function close(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

async function fixture(t, overrides = {}) {
  const authorized = { token: false, cookie: false };
  const calls = { auth: 0, web: 0 };
  let configuredToken;
  let policy;
  let xfo;
  let revoked = false;
  let redirect;
  const upstream = createServer(async (req, res) => {
    if (req.url === '/auth/agent-token' && req.method === 'POST') {
      calls.auth++;
      let body = '';
      for await (const chunk of req) body += chunk;
      authorized.token = JSON.parse(body).token === token;
      if (revoked) {
        res.writeHead(401).end();
        return;
      }
      res.setHeader('set-cookie', 'lab_session=' + session + '; HttpOnly; Secure; Path=/');
      res.writeHead(200).end();
      return;
    }
    calls.web++;
    authorized.cookie = req.headers.cookie === 'lab_session=' + session;
    if (req.url === '/update') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        origin: req.headers.origin,
        csrf: req.headers['x-csrf-token'],
        enabled: JSON.parse(body).enabled,
      }));
      return;
    }
    if (req.url === '/slow') return;
    if (revoked) {
      res.writeHead(401).end('denied');
      return;
    }
    if (redirect) {
      res.writeHead(302, { location: redirect }).end();
      return;
    }
    if (policy) res.setHeader('content-security-policy', policy);
    if (xfo) res.setHeader('x-frame-options', xfo);
    res.setHeader('set-cookie', 'upstream-only=' + session + '; HttpOnly');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>Live RSI fixture</h1>');
  });
  const portalUrl = await listen(upstream);
  t.after(() => close(upstream));
  const portal = await startPortalProxy({
    hostOrigin,
    readConfiguration: async () => ({ portalUrl, agentToken: configuredToken }),
    ...overrides,
  });
  t.after(() => portal.stop());
  t.diagnostic('guide=' + portal.origin + ' relay=' + portal.relayOrigin + ' mock=' + portalUrl);

  let access;
  async function guide() {
    const response = await fetch(portal.url ?? portal.origin, { headers: frameHeaders(hostOrigin) });
    const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
    if (cookie) access = cookie;
    return response;
  }
  async function relayHeaders() {
    if (!access) await (await guide()).text();
    return access ? { cookie: access } : {};
  }

  return {
    portal,
    authorized,
    calls,
    bind: () => { configuredToken = token; },
    setPolicy: (value, frameOption) => { policy = value; xfo = frameOption; },
    revoke: () => { revoked = true; },
    redirectTo: (location) => { redirect = location; },
    guide,
    relayHeaders,
    frame: async (path = '/') => fetch(new URL(path, portal.relayOrigin), {
      headers: { ...frameHeaders(portal.origin), ...await relayHeaders() },
    }),
  };
}

test('guide hosts the bind flow before authentication and isolates a configured relay', async (t) => {
  const f = await fixture(t);
  const guide = await f.guide();
  const guideHtml = await guide.text();
  assert.equal(guide.status, 200);
  assert.match(guideHtml, /粘贴 Agent Token/);
  assert.match(guideHtml, /GitHub/);
  assert.match(guideHtml, /actions\/connection\/bind/);
  assert.equal(f.calls.auth, 0);
  assert.ok(guide.headers.get('content-security-policy').includes('frame-ancestors ' + hostOrigin));

  f.bind();
  const html = await (await f.guide()).text();
  assert.notEqual(f.portal.origin, f.portal.relayOrigin);
  assert.ok(html.includes(f.portal.relayOrigin));
  assert.ok(!html.includes(token));
});

test('one private session serves an expressly allowed document without changing framing policy', async (t) => {
  const f = await fixture(t);
  f.bind();
  const policy = "default-src 'self'; frame-ancestors " + hostOrigin + ' ' + f.portal.origin;
  f.setPolicy(policy);
  const result = await Promise.all([f.frame(), f.frame()]);
  for (const response of result) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-security-policy'), policy);
    assert.ok(response.headers.getSetCookie().every((cookie) => !cookie.includes(session)));
    assert.match(await response.text(), /Live RSI fixture/);
  }
  assert.equal(f.calls.auth, 1);
  assert.equal(f.calls.web, 2);
  assert.deepEqual(f.authorized, { token: true, cookie: true });

  const wildcardPolicy = 'frame-ancestors ' + hostOrigin + ' http://127.0.0.1:*';
  f.setPolicy(wildcardPolicy);
  const wildcard = await f.frame();
  assert.equal(wildcard.headers.get('content-security-policy'), wildcardPolicy);
  assert.match(await wildcard.text(), /Live RSI fixture/);
});

test('denied and incompletely allowed documents are replaced with a safe card', async (t) => {
  const f = await fixture(t);
  f.bind();
  const policies = [
    ["frame-ancestors 'none'", 'DENY'],
    ['frame-ancestors ' + hostOrigin],
    ['frame-ancestors ' + hostOrigin + ' ' + f.portal.origin, 'SAMEORIGIN'],
    [undefined],
  ];
  for (const [policy, xfo] of policies) {
    f.setPolicy(policy, xfo);
    const response = await f.frame();
    const html = await response.text();
    assert.match(html, /data-state="framing"/);
    assert.ok(!html.includes('Live RSI fixture'));
    assert.ok(!html.includes(token));
  }
});

test('untrusted Host, browser ancestry, and absolute-form URLs never reach the upstream', async (t) => {
  const f = await fixture(t);
  const rogue = await fetch(f.portal.relayOrigin, { headers: frameHeaders('https://unrelated.example.test') });
  assert.equal(rogue.status, 403);
  const forwarded = await fetch(f.portal.relayOrigin, {
    headers: { ...frameHeaders(f.portal.origin), 'x-forwarded-host': 'other.example.test' },
  });
  assert.equal(forwarded.status, 403);
  const badHost = await new Promise((resolve, reject) => {
    const req = request(f.portal.relayOrigin, {
      path: 'http://other.example.test/',
      headers: { ...frameHeaders(f.portal.origin), host: 'other.example.test' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end();
  });
  assert.equal(badHost, 403);
  const absolutePath = await new Promise((resolve, reject) => {
    const req = request(f.portal.relayOrigin, {
      path: 'http://other.example.test/',
      headers: frameHeaders(f.portal.origin),
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end();
  });
  assert.equal(absolutePath, 403);
  assert.deepEqual(f.calls, { auth: 0, web: 0 });
});

test('revocation clears the cookie and stops automatic renewal for the rejected token', async (t) => {
  const f = await fixture(t);
  f.bind();
  f.setPolicy('frame-ancestors ' + hostOrigin + ' ' + f.portal.origin);
  await (await f.frame()).text();
  f.revoke();
  const revoked = await f.frame();
  assert.match(await revoked.text(), /data-state="unauthorized"/);
  assert.match(await (await f.frame()).text(), /data-state="unauthorized"/);
  assert.deepEqual(f.calls, { auth: 1, web: 2 });
  assert.match(await (await f.guide()).text(), /粘贴 Agent Token/);
});

test('deadline and cross-origin redirect return safe cards and stop releases both ports', async (t) => {
  const f = await fixture(t, { timeoutMs: 600 });
  f.bind();
  const outage = await f.frame('/slow');
  const outageHtml = await outage.text();
  assert.match(outageHtml, /data-state="unavailable"/);
  assert.ok(!outageHtml.includes(session));
  f.redirectTo('https://elsewhere.example.test/secret');
  const foreign = await f.frame();
  assert.match(await foreign.text(), /data-state="unavailable"/);

  await f.portal.stop();
  for (const origin of [f.portal.origin, f.portal.relayOrigin]) {
    await assert.rejects(fetch(origin), /fetch failed/);
  }
});

test('relay forwards the authorized browser mutation with its original CSRF and Origin headers', async (t) => {
  const f = await fixture(t);
  f.bind();
  const access = await f.relayHeaders();
  const update = (origin) => fetch(new URL('/update', f.portal.relayOrigin), {
    method: 'POST',
    headers: {
      ...access,
      origin,
      referer: f.portal.relayOrigin + '/',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-csrf-token': 'mock-csrf',
    },
    body: '{"enabled":true}',
  });
  assert.equal((await update('https://unrelated.example.test')).status, 403);
  assert.equal(f.calls.web, 0);
  const response = await update(f.portal.relayOrigin);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    origin: f.portal.relayOrigin,
    csrf: 'mock-csrf',
    enabled: true,
  });
});


test('forged local browser metadata without the per-activation capability fails closed', async (t) => {
  const f = await fixture(t);
  f.bind();
  const bareGuide = await fetch(f.portal.origin, { headers: frameHeaders(hostOrigin) });
  assert.equal(bareGuide.status, 403);
  const spoofed = await fetch(f.portal.relayOrigin, { headers: frameHeaders(f.portal.origin) });
  assert.equal(spoofed.status, 403);
  assert.deepEqual(f.calls, { auth: 0, web: 0 });

  const guide = await f.guide();
  const localCookie = guide.headers.getSetCookie()[0];
  assert.match(localCookie, /HttpOnly/);
  assert.match(localCookie, /Partitioned/);
  assert.ok(!localCookie.includes(token));
  assert.ok(!localCookie.includes(session));
  assert.ok(!(await guide.text()).includes(localCookie.split('=')[1].split(';')[0]));

  f.setPolicy('frame-ancestors ' + hostOrigin + ' ' + f.portal.origin);
  assert.match(await (await f.frame()).text(), /Live RSI fixture/);
  assert.equal(f.authorized.cookie, true);
});


test('relay cannot be used to reach encoded upstream authentication routes', async (t) => {
  const f = await fixture(t);
  f.bind();
  for (const path of ['/%61uth/agent-token', '/something/..%2fauth/agent-token']) {
    const response = await f.frame(path);
    assert.equal(response.status, 403);
  }
  assert.deepEqual(f.calls, { auth: 0, web: 0 });
});
