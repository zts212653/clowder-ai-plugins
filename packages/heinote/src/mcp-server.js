import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { INVOKE_ACTION, invokeInput } from './invoke.js';

export function createHeiNoteMcpServer(client) {
  const server = new McpServer({ name: 'heinote', version: '0.1.0' });
  server.registerTool('heinote_invoke', {
    description: 'Invoke HeiNote content JSON API endpoints under /api/v1/{spaces,pages,search,databases,memos,todos} using the configured Agent token. Read https://heinote.shrc.babelgo.cn/api/v1/agent-api.md for endpoint parameters. Returns the upstream JSON response. POST, PUT, PATCH and DELETE can change saved data. Use the official CLI for binary attachments.',
    inputSchema: invokeInput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, async (input, call) => {
    try {
      const reply = await client.invoke(INVOKE_ACTION, input, call);
      if (!reply.ok) {
        const { message, status, code } = reply.error;
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: message, status, code: code ?? undefined }) }],
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(reply.result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : 'HeiNote request failed' }],
      };
    }
  });
  return server;
}
