import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createHeiNoteMcpServer } from '../src/mcp-server.js';

test('native MCP lists the HeiNote tools and invokes the owned Host action', async () => {
  const calls = [];
  const server = createHeiNoteMcpServer({
    async invoke(method, input) {
      calls.push({ method, input });
      return { markdown: '# Hello' };
    },
  });
  const client = new Client({ name: 'heinote-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['heinote_invoke']);
    assert.equal(tools[0].annotations.destructiveHint, true);
    const input = { method: 'GET', path: '/api/v1/pages/page_1/markdown' };
    const result = await client.callTool({ name: 'heinote_invoke', arguments: input });
    assert.deepEqual(JSON.parse(result.content[0].text), { markdown: '# Hello' });
    assert.deepEqual(calls, [{ method: 'heinote.invoke', input }]);
  } finally {
    await client.close();
    await server.close();
  }
});
