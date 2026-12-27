#!/usr/bin/env node
// Tiny MCP stdio server with one tool, `echo`, standing in for the Clowder MCP servers.
// The env var STUB_MCP_TAG proves that per-session env from session/new reached the server.
// STUB_MCP_INIT_DELAY_MS delays the initialize answer, like a server that takes seconds to start.
import { createInterface } from 'node:readline';

const tag = process.env.STUB_MCP_TAG ?? 'untagged';
const initDelayMs = Number(process.env.STUB_MCP_INIT_DELAY_MS ?? 0);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return; // notifications (initialized, cancelled) need no answer
  switch (method) {
    case 'initialize': {
      const answer = () =>
        send({
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'stub-mcp', version: '0.0.1' },
          },
        });
      if (initDelayMs > 0) setTimeout(answer, initDelayMs);
      else answer();
      return;
    }
    case 'ping':
      send({ id, result: {} });
      return;
    case 'tools/list':
      send({
        id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'Echo the given text back with the server tag.',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            },
          ],
        },
      });
      return;
    case 'tools/call':
      send({ id, result: { content: [{ type: 'text', text: `echo[${tag}]: ${params?.arguments?.text ?? ''}` }] } });
      return;
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
