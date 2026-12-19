import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createModuleActionClient } from '@clowder-ai/plugin-sdk';
import { createPlansMcpServer } from './plans-mcp-server.js';

const server = createPlansMcpServer(createModuleActionClient());
await server.connect(new StdioServerTransport());
