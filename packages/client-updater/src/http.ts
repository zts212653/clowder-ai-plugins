export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface NetworkPolicy {
  /** Exact origins the provider may contact. HTTPS is required unless listed as insecure. */
  allowedOrigins: ReadonlySet<string>;
  /** The single explicitly trusted internal origin that may use plain HTTP. */
  insecureOrigins: ReadonlySet<string>;
}

export const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_URL_LENGTH = 2_048;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'cookie',
  'range',
  'if-range',
  'te',
  'trailer',
]);

const PRIVATE_HOST =
  /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|\[::1\])$/;

function isPrivateHost(hostname: string): boolean {
  if (!PRIVATE_HOST.test(hostname)) return false;
  const octets = hostname.match(/\d{1,3}/g);
  return octets === null || octets.every((octet) => Number(octet) <= 255);
}

/**
 * Accepts at most one plain-HTTP origin and only when it is loopback or RFC 1918.
 * `undefined` means no plain HTTP source; `null` means invalid configuration.
 */
export function parseInsecureOrigin(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes(',')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  return isPrivateHost(parsed.hostname) ? parsed.origin : null;
}

function isOriginAllowed(url: URL, policy: NetworkPolicy): boolean {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username || url.password) return false;
  if (!policy.allowedOrigins.has(url.origin)) return false;
  if (url.protocol === 'http:' && !policy.insecureOrigins.has(url.origin)) return false;
  return true;
}

export function toAllowedUrl(value: unknown, policy: NetworkPolicy): URL | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  return isOriginAllowed(parsed, policy) ? parsed : null;
}

/** URL safe to surface to the Host: no credentials, query or fragment. */
export function publicUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Validates administrator-provided request headers without allowing framing/transport overrides. */
export function normalizeHeaders(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const headers: Record<string, string> = Object.create(null);
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(value)) {
    if (typeof rawValue !== 'string') return null;
    const name = rawName.trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) return null;
    if (FORBIDDEN_HEADERS.has(name)) return null;
    if (rawValue.length > 8_192 || /[\r\n\0]/.test(rawValue)) return null;
    if (Object.hasOwn(headers, name)) return null;
    headers[name] = rawValue;
    count += 1;
    if (count > 32) return null;
  }
  return headers;
}

function crossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  const accept = headers.accept;
  const userAgent = headers['user-agent'];
  if (accept) safe.accept = accept;
  if (userAgent) safe['user-agent'] = userAgent;
  return safe;
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

export interface FetchTextOptions {
  policy: NetworkPolicy;
  fetchImpl: FetchLike;
  headers?: Record<string, string>;
  signal?: AbortSignal | undefined;
  maxBytes?: number;
}

/**
 * GETs a text document, following only redirects that stay inside the source policy.
 * Sensitive headers are dropped as soon as a redirect changes origin; callers decide
 * whether a credential belongs on the first request at all.
 */
export async function fetchText(url: string, options: FetchTextOptions): Promise<string | null> {
  const policy = options.policy;
  const initial = toAllowedUrl(url, policy);
  if (!initial) return null;
  let current: URL = initial;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  if (signal.aborted) return null;
  let headers: Record<string, string> = { ...(options.headers ?? {}) };
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await options.fetchImpl(current.toString(), { method: 'GET', redirect: 'manual', headers, signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || hop === MAX_REDIRECTS) return null;
        const next = new URL(location, current);
        if (!isOriginAllowed(next, policy)) return null;
        if (next.origin !== current.origin) headers = crossOriginHeaders(headers);
        current = next;
        continue;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return null;
      }
      const body = await readLimited(response, options.maxBytes ?? MAX_MANIFEST_BYTES);
      if (!body) return null;
      return new TextDecoder('utf-8').decode(body);
    }
    return null;
  } catch {
    return null;
  }
}
