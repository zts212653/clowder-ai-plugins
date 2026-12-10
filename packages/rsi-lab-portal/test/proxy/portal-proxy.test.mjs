import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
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
  let forwardedRequest;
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
    forwardedRequest = { origin: req.headers.origin, referer: req.headers.referer };
    authorized.cookie = req.headers.cookie === 'lab_session=' + session;
    if (req.url === '/update' || req.url === '/inspect' || req.url === '/head') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        origin: req.headers.origin,
        referer: req.headers.referer,
        csrf: req.headers['x-csrf-token'],
        enabled: body ? JSON.parse(body).enabled : undefined,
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
  t.diagnostic('portal=' + portal.origin + ' mock=' + portalUrl);

  const guide = () => fetch(portal.url, { headers: frameHeaders(hostOrigin) });

  return {
    portal,
    portalUrl,
    authorized,
    calls,
    get forwardedRequest() { return forwardedRequest; },
    bind: () => { configuredToken = token; },
    setPolicy: (value, frameOption) => { policy = value; xfo = frameOption; },
    revoke: () => { revoked = true; },
    redirectTo: (location) => { redirect = location; },
    guide,
    frame: async (path = '/') => fetch(new URL(path, portal.origin), {
      headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin', referer: portal.url },
    }),
  };
}

test('one Host frame opens the unbound guide or the live portal', async (t) => {
  const f = await fixture(t);
  const guide = await f.guide();
  const guideHtml = await guide.text();
  assert.equal(guide.status, 200);
  assert.match(guideHtml, /粘贴 lab_tok_/);
  assert.match(guideHtml, /GitHub/);
  assert.match(guideHtml, /actions\/connection\/bind/);
  assert.equal(f.calls.auth, 0);
  const csp = guide.headers.get('content-security-policy');
  const [, js] = /<script>([\s\S]+)<\/script>/.exec(guideHtml);
  assert.ok(csp.includes('frame-ancestors ' + hostOrigin));
  assert.ok(csp.includes("'sha256-" + createHash('sha256').update(js).digest('base64') + "'"));
  assert.ok(guideHtml.includes(f.portalUrl));
  assert.match(guideHtml, /保存 Agent Token[\s\S]*自动检测内置 MCP 通道[\s\S]*建立网页会话并进入 RSI Lab/);
  assert.match(js, /location\.replace\('\/'\)/);

  f.bind();
  const html = await (await f.guide()).text();
  assert.match(html, /Live RSI fixture/);
  assert.ok(!html.includes('<iframe'));
  assert.ok(!html.includes(token));
});

test('one private session serves an expressly allowed document without changing framing policy', async (t) => {
  const f = await fixture(t);
  f.bind();
  const policy = "default-src 'self'; frame-ancestors " + hostOrigin;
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

  const wildcardPolicy = 'frame-ancestors http://localhost:*';
  f.setPolicy(wildcardPolicy);
  const wildcard = await f.frame();
  assert.equal(wildcard.headers.get('content-security-policy'), wildcardPolicy);
  assert.match(await wildcard.text(), /Live RSI fixture/);

  f.setPolicy('frame-ancestors *');
  assert.match(await (await f.frame()).text(), /Live RSI fixture/);
  f.setPolicy(undefined);
  assert.match(await (await f.frame()).text(), /Live RSI fixture/);
  f.setPolicy(undefined, 'ALLOWALL');
  assert.match(await (await f.frame()).text(), /Live RSI fixture/);
});

test('explicit framing refusal returns a retry card with the Host handoff', async (t) => {
  const f = await fixture(t);
  f.bind();
  const policies = [
    [undefined, 'DENY'],
    ["frame-ancestors 'none'"],
    ['frame-ancestors ' + hostOrigin + ' ' + f.portal.origin, 'SAMEORIGIN'],
    ["frame-ancestors 'self'"],
  ];
  for (const [policy, xfo] of policies) {
    f.setPolicy(policy, xfo);
    const response = await f.frame();
    const html = await response.text();
    assert.match(html, /data-state="framing"/);
    assert.match(html, /工具侧栏.*在外部浏览器打开/);
    assert.match(html, /重试内嵌/);
    assert.ok(!html.includes('Live RSI fixture'));
    assert.ok(!html.includes(token));
  }
});

test('guide opts into the Host theme bridge and rejects unauthenticated messages', async (t) => {
  const f = await fixture(t);
  const html = await (await f.guide()).text();
  const [, script] = /<script>([\s\S]+)<\/script>/.exec(html);
  const listeners = new Map();
  const sent = [];
  const root = { dataset: {} };
  const parent = { postMessage: (message, origin) => sent.push({ ...message, origin }) };
  const nonce = 'frame-nonce';
  runInNewContext(script, {
    parent,
    document: { body: { dataset: { hostOrigin } }, documentElement: root, querySelector: () => null, querySelectorAll: () => [] },
    window: { name: nonce, addEventListener: (event, listener) => listeners.set(event, listener) },
  });
  const channel = 'clowder-plugin-ui/v1';
  assert.deepEqual(sent, [{ channel, nonce, type: 'ready', origin: hostOrigin }]);
  assert.ok(html.includes('"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", sans-serif'));
  const deliver = listeners.get('message');
  const data = { channel, nonce, type: 'theme', theme: 'dark' };
  const message = { origin: hostOrigin, source: parent, data };
  deliver({ ...message, origin: 'https://other.example.test' });
  deliver({ ...message, source: {} });
  deliver({ ...message, data: { ...data, nonce: 'wrong' } });
  deliver({ ...message, data: { ...data, channel: 'wrong' } });
  assert.equal(root.dataset.theme, undefined);
  deliver(message);
  assert.equal(root.dataset.theme, 'dark');
  deliver({ ...message, data: { ...data, theme: 'light' } });
  assert.equal(root.dataset.theme, 'light');
});

test('untrusted Host, browser ancestry, and absolute-form URLs never reach the upstream', async (t) => {
  const f = await fixture(t);
  const rogue = await fetch(f.portal.origin, { headers: frameHeaders('https://unrelated.example.test') });
  assert.equal(rogue.status, 403);
  const forwarded = await fetch(f.portal.origin, {
    headers: { ...frameHeaders(f.portal.origin), 'x-forwarded-host': 'other.example.test' },
  });
  assert.equal(forwarded.status, 403);
  const badHost = await new Promise((resolve, reject) => {
    const req = request(f.portal.origin, {
      path: 'http://other.example.test/',
      headers: { ...frameHeaders(f.portal.origin), host: 'other.example.test' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end();
  });
  assert.equal(badHost, 403);
  const absolutePath = await new Promise((resolve, reject) => {
    const req = request(f.portal.origin, {
      path: 'http://other.example.test/',
      headers: frameHeaders(f.portal.origin),
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end();
  });
  assert.equal(absolutePath, 403);
  assert.deepEqual(f.calls, { auth: 0, web: 0 });
});

test('revocation clears the session and stops automatic renewal for the rejected token', async (t) => {
  const f = await fixture(t);
  f.bind();
  f.setPolicy('frame-ancestors ' + hostOrigin + ' ' + f.portal.origin);
  await (await f.frame()).text();
  f.revoke();
  const revoked = await f.frame();
  assert.match(await revoked.text(), /data-state="unauthorized"/);
  assert.match(await (await f.frame()).text(), /data-state="unauthorized"/);
  assert.deepEqual(f.calls, { auth: 1, web: 2 });
  assert.match(await (await f.guide()).text(), /粘贴 lab_tok_/);
});

test('deadline and cross-origin redirect return safe cards and stop releases the listener', async (t) => {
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
  await assert.rejects(fetch(f.portal.origin), /fetch failed/);
});

test('proxy rewrites browser Origin and Referer to the upstream while preserving the path', async (t) => {
  const f = await fixture(t);
  f.bind();
  const update = (origin) => fetch(new URL('/update', f.portal.origin), {
    method: 'POST',
    headers: {
      origin,
      referer: f.portal.origin + '/page/settings',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-csrf-token': 'mock-csrf',
    },
    body: '{"enabled":true}',
  });
  assert.equal((await update('https://unrelated.example.test')).status, 403);
  assert.equal(f.calls.web, 0);
  const response = await update(f.portal.origin);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    origin: new URL(f.portalUrl).origin,
    referer: new URL('/page/settings', f.portalUrl).href,
    csrf: 'mock-csrf',
    enabled: true,
  });
  assert.equal(f.forwardedRequest.referer, new URL('/page/settings', f.portalUrl).href);
});

test('GET and HEAD proxy requests rewrite Origin and Referer before reaching the upstream', async (t) => {
  const f = await fixture(t);
  f.bind();
  const response = await fetch(new URL('/inspect', f.portal.origin), {
    headers: { 'sec-fetch-site': 'same-origin', referer: f.portal.url },
  });
  const requestInfo = await response.json();
  assert.equal(requestInfo.origin, new URL(f.portalUrl).origin);
  assert.equal(requestInfo.referer, new URL('/', f.portalUrl).href);
  assert.ok(!JSON.stringify(requestInfo).includes(f.portal.origin));
  const head = await fetch(new URL('/head', f.portal.origin), {
    method: 'HEAD',
    headers: { 'sec-fetch-site': 'same-origin', referer: f.portal.origin + '/page' },
  });
  assert.equal(head.status, 200);
  assert.equal(f.forwardedRequest.origin, new URL(f.portalUrl).origin);
  assert.equal(f.forwardedRequest.referer, new URL('/page', f.portalUrl).href);
});


test('untrusted parent metadata fails closed without a capability cookie', async (t) => {
  const f = await fixture(t);
  f.bind();
  const spoofed = await fetch(f.portal.origin, { headers: frameHeaders('https://unrelated.example.test') });
  assert.equal(spoofed.status, 403);
  assert.deepEqual(f.calls, { auth: 0, web: 0 });

  const guide = await f.guide();
  const guideHtml = await guide.text();
  assert.ok(!guideHtml.includes(token));
  assert.deepEqual(guide.headers.getSetCookie(), []);

  f.setPolicy('frame-ancestors ' + hostOrigin);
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
