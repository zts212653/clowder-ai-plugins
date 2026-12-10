import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CallToolRequestSchema,
  InitializeRequestSchema,
  InitializeResultSchema,
  isJSONRPCErrorResponse,
  isJSONRPCResultResponse,
  type JSONRPCErrorResponse,
  type JSONRPCResultResponse,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  McpError,
  type Request,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import { normalizeRsiPortalUrl } from '../credentials/parse.js';

const messages = {
  'missing-token': '请先绑定 RSI Lab Agent Token。',
  unauthorized: 'RSI Lab Agent Token 已失效，请重新签发并绑定。',
  timeout: 'RSI Lab MCP 响应超时，请稍后重试。',
  unavailable: '当前无法连接 RSI Lab MCP。',
  'invalid-request': 'RSI Lab MCP 收到无效请求。',
  upstream: 'RSI Lab MCP 拒绝了请求。',
};

type FailureCode = keyof typeof messages;
type RelayResult =
  | { ok: true; result: JSONRPCResultResponse['result'] }
  | { ok: false; code: FailureCode; message: string; upstreamCode?: number };

const failure = (code: FailureCode): RelayResult => ({ ok: false, code, message: messages[code] });

class UpstreamRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

function safeUpstreamMessage(message: string, agentToken: string | undefined) {
  const redacted = agentToken ? message.replaceAll(agentToken, '[redacted]') : message;
  return [...redacted
    .replace(/\blab_tok_[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g, '[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\r\n]+/g, ' ')
    .trim()]
    .slice(0, 240)
    .join('');
}

const defaultInitialization = {
  protocolVersion: LATEST_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: 'clowder-rsi-lab-portal', version: '1.0.0' },
};

export function createRsiMcpBridge(options: {
  portalUrl: string;
  agentToken?: string;
  onUnauthorized?: () => void | Promise<void>;
  timeoutMs?: number;
}) {
  const { agentToken, onUnauthorized, timeoutMs = 8_000 } = options;
  const origin = normalizeRsiPortalUrl(options.portalUrl);
  const lifecycle = new AbortController();
  const pending = new Map<number, (message: JSONRPCResultResponse | JSONRPCErrorResponse) => void>();
  let transport: StreamableHTTPClientTransport | undefined;
  let initialization: ReturnType<typeof initialize> | undefined;
  let nextId = 0;
  let revoked = false;

  async function request(connection: StreamableHTTPClientTransport, input: Request) {
    const id = ++nextId;
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(timeoutMs)]);
    let rejectRequest!: (reason: unknown) => void;
    const abort = () => rejectRequest(signal.reason);
    signal.throwIfAborted();
    const response = new Promise<JSONRPCResultResponse | JSONRPCErrorResponse>((resolve, reject) => {
      pending.set(id, resolve);
      rejectRequest = reject;
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const [, message] = await Promise.all([connection.send({ jsonrpc: '2.0', id, ...input }), response]);
      if ('error' in message) throw new UpstreamRpcError(
        message.error.code,
        safeUpstreamMessage(message.error.message, agentToken),
      );
      return message.result;
    } finally {
      pending.delete(id);
      signal.removeEventListener('abort', abort);
    }
  }

  async function disconnect(expected = transport) {
    if (expected !== transport) return;
    transport = undefined;
    initialization = undefined;
    await expected?.close();
  }

  async function initialize(params: Request['params']) {
    const connection = new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + agentToken }, redirect: 'error' },
      fetch: (url, init) => fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(timeoutMs), ...(init?.signal ? [init.signal] : [])]),
      }),
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 500, maxReconnectionDelay: 500, reconnectionDelayGrowFactor: 1 },
    });
    transport = connection;
    connection.onerror = (error) => {
      if (error instanceof StreamableHTTPError && error.code === 401 && !revoked) {
        revoked = true;
        // Teardown and the embed notification cannot replace the safe 401 diagnosis.
        void Promise.allSettled([disconnect(connection), Promise.resolve().then(onUnauthorized)]);
      }
    };
    connection.onmessage = (message) => {
      if ((isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) && typeof message.id === 'number') {
        pending.get(message.id)?.(message);
      }
    };
    await connection.start();
    const result = await request(connection, { method: 'initialize', params: params ?? defaultInitialization });
    const parsed = InitializeResultSchema.parse(result);
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(parsed.protocolVersion)) throw new Error('Unsupported MCP protocol');
    connection.setProtocolVersion(parsed.protocolVersion);
    await connection.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return { connection, result };
  }

  async function relay(input: unknown): Promise<RelayResult> {
    if (!agentToken) return failure('missing-token');
    if (revoked) return failure('unauthorized');
    if (!origin || lifecycle.signal.aborted) return failure('unavailable');
    const validated = input && typeof input === 'object' && 'method' in input
      ? input.method === 'initialize'
        ? InitializeRequestSchema.safeParse({ ...input, params: 'params' in input ? input.params : defaultInitialization })
        : input.method === 'tools/list'
          ? ListToolsRequestSchema.safeParse(input)
          : input.method === 'tools/call' ? CallToolRequestSchema.safeParse(input) : undefined
      : undefined;
    if (!validated?.success) return failure('invalid-request');
    const message = validated.data;
    try {
      if (!initialization) {
        const opening = initialize(message.method === 'initialize' ? message.params : undefined);
        const connection = transport;
        initialization = opening.catch(async (error: unknown) => {
          await disconnect(connection);
          throw error;
        });
      }
      const { connection, result: initialized } = await initialization;
      if (revoked) return failure('unauthorized');
      const result = message.method === 'initialize' ? initialized : await request(connection, message).catch(async (error: unknown) => {
        if (error instanceof StreamableHTTPError && error.code === 404) await disconnect(connection);
        throw error;
      });
      if (revoked) return failure('unauthorized');
      // HTTP responses can reflect Authorization text. Keep credentials out of every protocol result.
      const serialized = JSON.stringify(result).replaceAll(agentToken, '[redacted]');
      return { ok: true, result: JSON.parse(serialized) as JSONRPCResultResponse['result'] };
    } catch (error) {
      if (revoked) return failure('unauthorized');
      if (error instanceof Error && error.name === 'TimeoutError') return failure('timeout');
      if (error instanceof UpstreamRpcError) {
        return {
          ok: false,
          code: 'upstream',
          message: error.message || messages.upstream,
          upstreamCode: error.code,
        };
      }
      if (error instanceof McpError) return { ok: false, code: 'upstream', message: messages.upstream, upstreamCode: error.code };
      return failure('unavailable');
    }
  }

  return {
    relay,
    async connectionTest(): Promise<{
      ok: boolean;
      message: string;
      details?: { code?: string; toolCount?: number; tools?: { name: string; readOnly: boolean }[] };
    }> {
      const result = await relay({ method: 'tools/list' });
      if (!result.ok) return { ok: false, message: result.message, details: { code: result.code } };
      const inventory = ListToolsResultSchema.safeParse(result.result);
      if (!inventory.success) {
        return { ok: false, message: messages.unavailable, details: { code: 'unavailable' } };
      }
      const { tools } = inventory.data;
      return {
        ok: true,
        message: 'RSI Lab MCP 已连接。',
        details: {
          toolCount: tools.length,
          tools: tools.slice(0, 40).map((tool) => ({
            name: safeUpstreamMessage(tool.name, agentToken),
            readOnly: tool.annotations?.readOnlyHint === true,
          })),
        },
      };
    },
    async close() {
      lifecycle.abort();
      await disconnect();
    },
  };
}
