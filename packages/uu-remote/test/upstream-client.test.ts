import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { UpstreamClient } from '../runtime/upstream.js';

test('local capability writes carry the loopback Origin required by the Host', async () => {
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ method: request.method, origin: request.headers.origin, csrf: request.headers['x-csrf-token'] });
    if (request.method === 'GET' && request.url === '/api/session') {
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'session=local; Path=/' });
      return response.end(JSON.stringify({ userId: 'owner', csrfToken: 'csrf-local' }));
    }
    if (request.headers.origin !== `http://127.0.0.1:${server.address().port}` || request.headers['x-csrf-token'] !== 'csrf-local') {
      response.writeHead(403, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ error: 'Capability writes require direct localhost Hub access' }));
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new UpstreamClient({ baseUrl: `http://127.0.0.1:${server.address().port}` });
  try {
    const result = await client.json('POST', '/api/plugins/demo/actions/op/inspect', { source: 'uu-remote' });
    assert.deepEqual(result, { ok: true });
    assert.equal(seen.at(-1).origin, `http://127.0.0.1:${server.address().port}`);
    assert.equal(seen.at(-1).csrf, 'csrf-local');
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
  }
});
