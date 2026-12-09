import type { ModuleActionCallOptions } from '@clowder-ai/plugin-sdk';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  InitializeRequestSchema,
  ListToolsRequestSchema,
  McpError,
  type Request,
  type Result,
} from '@modelcontextprotocol/sdk/types.js';

export const RSI_MCP_RELAY_ACTION = 'rsiLab.mcp.relay';

type RsiActionClient = {
  invoke(method: string, input: unknown, options: ModuleActionCallOptions): Promise<unknown>;
};

const name = 'clowder-rsi-lab-portal';
const localCapabilities = { tools: {} };
const actionUnavailable = '当前无法通过 Clowder Host 连接 RSI Lab MCP。';

function isResult(value: unknown): value is Result {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createRsiMcpServer(client: RsiActionClient) {
  const server = new Server({ name, version: '1.0.0' }, { capabilities: localCapabilities });

  async function invoke(request: Request, signal: AbortSignal) {
    let reply: unknown;
    // Host turn metadata is used for authentication by the action client and
    // never put in the public provider request.
    const { _meta, ...params } = request.params ?? {};
    try {
      reply = await client.invoke(
        RSI_MCP_RELAY_ACTION,
        { method: request.method, ...(request.params ? { params } : {}) },
        { _meta, signal },
      );
    } catch {
      throw new McpError(ErrorCode.InternalError, actionUnavailable);
    }
    if (isResult(reply) && reply.ok === true && isResult(reply.result)) return { result: reply.result };
    if (isResult(reply) && reply.ok === false && typeof reply.code === 'string' && typeof reply.message === 'string') {
      return {
        code: reply.code,
        message: reply.message,
        upstreamCode: typeof reply.upstreamCode === 'number' ? reply.upstreamCode : ErrorCode.InternalError,
      };
    }
    throw new McpError(ErrorCode.InternalError, actionUnavailable);
  }

  server.setRequestHandler(InitializeRequestSchema, async (request, { signal }) => {
    const response = await invoke(request, signal);
    if (response.result) return response.result;
    return {
      protocolVersion: request.params.protocolVersion,
      capabilities: localCapabilities,
      serverInfo: { name, version: '1.0.0' },
      instructions: response.message,
    };
  });
  server.setRequestHandler(ListToolsRequestSchema, async (request, { signal }) => {
    const response = await invoke(request, signal);
    if (response.result) return response.result;
    if (response.code === 'missing-token') return { tools: [] };
    throw new McpError(response.upstreamCode, response.message);
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const response = await invoke(request, signal);
    if (response.result) return response.result;
    throw new McpError(response.upstreamCode, response.message);
  });
  return server;
}
