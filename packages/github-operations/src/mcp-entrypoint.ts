import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createModuleActionClient } from '@clowder-ai/plugin-sdk';
import { createRemoteTrackingMcpServer } from './tracking-mcp-server.js';

const shutdown = new AbortController();
const client = createModuleActionClient();
const server = createRemoteTrackingMcpServer({
  invoke: (method, input, call) => client.invoke(method, input, {
    ...call,
    signal: call.signal ? AbortSignal.any([call.signal, shutdown.signal]) : shutdown.signal,
  }),
});
const close = () => {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  void server.close();
};
// The launching client relinquishes the pipe on shutdown, even when Node can't
// receive a catchable termination signal on Windows.
process.stdin.once('end', close);
process.stdin.once('close', close);
await server.connect(new StdioServerTransport());
