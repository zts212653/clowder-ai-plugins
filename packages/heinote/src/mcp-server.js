import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { INVOKE_ACTION, invokeInput } from './invoke.js';

export function createHeiNoteMcpServer(client) {
  const server = new McpServer({ name: 'heinote', version: '0.1.0' });
  server.registerTool('heinote_invoke', {
    description: 'Search, read or edit HeiNote pages and databases using the configured Agent token. Read https://heinote.shrc.babelgo.cn/api/v1/agent-api.md for endpoint parameters. Returns the upstream JSON response. POST, PATCH and DELETE can change saved data. Use the official CLI for binary attachments.',
    inputSchema: invokeInput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, async (input, call) => {
    try {
      const result = await client.invoke(INVOKE_ACTION, input, call);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : 'HeiNote request failed' }],
      };
    }
  });
  return server;
}
