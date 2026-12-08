import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const kimiWorkspaceWriter = 'write_workspace_file';
export const kimiWorkspaceMcpName = 'clowder-workspace';
export const kimiWorkspaceReader = 'read_workspace_file';
export const kimiWorkspaceReaderId = 'mcp__clowder-workspace__read_workspace_file';
export const kimiWorkspaceWriterId = 'mcp__clowder-workspace__write_workspace_file';

export async function serveKimiWorkspaceRead(workspace: string) {
  if (!workspace || !isAbsolute(workspace) || relative(workspace, await realpath(workspace)))
    throw new Error('Kimi workspace is unavailable');
  const server = new McpServer({ name: kimiWorkspaceMcpName, version: '1.0.0' });
  server.registerTool(
    kimiWorkspaceReader,
    {
      description: 'Read a UTF-8 text file within the current conversation workspace.',
      inputSchema: { path: z.string().min(1).max(512).describe('Path in the current workspace') },
      annotations: { readOnlyHint: true },
    },
    async ({ path }) => {
      const target = resolve(workspace, path);
      const subpath = relative(workspace, target);
      if (!subpath || subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath) ||
          relative(target, await realpath(target))) throw new Error('Path is outside the workspace or linked');
      const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const limit = 64 * 1024;
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > limit)
          throw new Error('Expected a regular text file of at most 64 KiB');
        const bytes = Buffer.alloc(limit + 1);
        const { bytesRead } = await file.read(bytes);
        if (bytesRead > limit) throw new Error('Expected a text file of at most 64 KiB');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
        return { content: [{ type: 'text', text }] };
      } finally {
        await file.close();
      }
    },
  );
  await server.connect(new StdioServerTransport());
}

export async function openKimiWorkspaceMcp(write: (input: { path: string; content: string }) => Promise<boolean>) {
  const token = randomUUID();
  const listener = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(404).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    const mcp = new McpServer({ name: kimiWorkspaceMcpName, version: '1.0.0' });
    mcp.registerTool(
      kimiWorkspaceWriter,
      {
        description: 'Request approval to create a new UTF-8 file within this conversation workspace.',
        inputSchema: { path: z.string().min(1).max(512), content: z.string().max(8000) },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async (input) => {
        const written = await write(input);
        return { content: [{ type: 'text', text: written ? 'Workspace file created' : 'Workspace write declined' }] };
      },
    );
    response.once('close', () => void mcp.close());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Kimi workspace MCP listener is unavailable');
  return {
    server: {
      type: 'http' as const,
      name: kimiWorkspaceMcpName,
      url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
    close() {
      listener.close();
      listener.closeAllConnections();
    },
  };
}
