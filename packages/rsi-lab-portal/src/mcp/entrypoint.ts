import { createModuleActionClient } from '@clowder-ai/plugin-sdk';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createRsiMcpServer } from './shared.js';

const server = createRsiMcpServer(createModuleActionClient());
await server.connect(new StdioServerTransport());
