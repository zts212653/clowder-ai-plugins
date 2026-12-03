import { createModuleActionClient } from '@clowder-ai/plugin-sdk';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createHeiNoteMcpServer } from './mcp-server.js';

await createHeiNoteMcpServer(createModuleActionClient()).connect(new StdioServerTransport());
