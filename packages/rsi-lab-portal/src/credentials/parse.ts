const tokenPattern = /\blab_tok_[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;

export function normalizeRsiPortalUrl(value: string): string | undefined {
  const input = value.trim();
  if (!URL.canParse(input)) return undefined;
  const url = new URL(input);
  if (url.username || url.password) return undefined;
  const loopback = url.hostname === '127.0.0.1';
  return url.protocol === 'https:' || (url.protocol === 'http:' && loopback) ? url.origin : undefined;
}

export function parseRsiCredentials(text: string): { agentToken: string; portalUrl?: string } | undefined {
  const tokens = [...new Set(text.match(tokenPattern) ?? [])];
  if (tokens.length !== 1) return undefined;
  const urls = text.match(/https?:\/\/[^\s<>"'\x60，。；、）】]+/gi) ?? [];
  const origins = new Set(urls.map((url) => normalizeRsiPortalUrl(url.replace(/[.,;)]+$/, ''))));
  if (origins.has(undefined) || origins.size > 1) return undefined;
  const [portalUrl] = origins;
  return { agentToken: tokens[0]!, ...(portalUrl ? { portalUrl } : {}) };
}
