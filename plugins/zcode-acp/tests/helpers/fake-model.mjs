// Local Anthropic-messages endpoint for tests. Each request is answered by a script step:
//   { text: 'reply' }                         stream a text answer
//   { tool: { name, input } }                 stream one tool_use block
//   { text: 'slow', delayMs: 200 }            pause between text pieces (cancel tests)
// When the script runs out the last step is repeated. Requests are recorded for assertions.
import { createServer } from 'node:http';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeModel({ script = [{ text: 'PONG' }], apiKey } = {}) {
  const requests = [];
  let step = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      if (req.method !== 'POST' || !/\/messages$/.test(req.url.split('?')[0])) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fake"}}');
        return;
      }
      let json = {};
      try {
        json = JSON.parse(body || '{}');
      } catch {}
      const headerKey = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '');
      const record = {
        url: req.url,
        apiKeyMatches: apiKey ? headerKey.includes(apiKey) : undefined,
        model: json.model,
        stream: json.stream,
        tools: (json.tools ?? []).map((tool) => tool.name),
        toolDescriptions: Object.fromEntries((json.tools ?? []).map((tool) => [tool.name, tool.description])),
        system: typeof json.system === 'string' ? json.system : (json.system ?? []).map((block) => block.text ?? '').join('\n'),
        messages: json.messages ?? [],
      };
      requests.push(record);
      const current = script[Math.min(step, script.length - 1)];
      step += 1;
      const message = { id: `msg_fake_${step}`, type: 'message', role: 'assistant', model: json.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1 } };
      if (json.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [{ type: 'text', text: current.text ?? 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 3 } }));
        return;
      }
      const sse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      sse('message_start', { type: 'message_start', message });
      if (current.tool) {
        const input = JSON.stringify(current.tool.input ?? {});
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_fake_${step}`, name: current.tool.name, input: {} } });
        sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: input } });
        sse('content_block_stop', { type: 'content_block_stop', index: 0 });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
      } else {
        const text = current.text ?? 'ok';
        const pieces = current.pieces ?? (text.length > 4 ? [text.slice(0, 2), text.slice(2)] : [text]);
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        for (const piece of pieces) {
          if (res.destroyed) return;
          sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
          await sleep(current.delayMs ?? 20);
        }
        sse('content_block_stop', { type: 'content_block_stop', index: 0 });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } });
      }
      sse('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    setScript(next) {
      script = next;
      step = 0;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
