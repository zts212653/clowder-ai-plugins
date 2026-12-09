const tokenPattern = /\blab_tok_[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;
const officialOrigin = 'https://rsi-lab.59-110-94-180.sslip.io';
const officialHostname = 'rsi-lab.59-110-94-180.sslip.io';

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
  const lines = text.split(/\r?\n/);
  const links = lines.flatMap((line, index) => {
    const matches = [...line.matchAll(/https?:\/\/[^\s<>"'\x60，。；、）】]+/gi)];
    return matches.map((match) => {
      const previousLine = lines[index - 1] ?? '';
      const precedingText = line.slice(0, match.index).trim();
      const label = matches.length > 1 ? '' : precedingText || (/https?:\/\//i.test(previousLine) ? '' : previousLine);
      const candidate = match[0].replace(/[.,;)]+$/, '');
      const origin = normalizeRsiPortalUrl(candidate);
      return {
        origin,
        official: origin === officialOrigin || (URL.canParse(candidate) && new URL(candidate).hostname === officialHostname),
        labelled: /\b(?:rsi\s*lab|portal|mcp)\b/i.test(label) && !/https?:\/\//i.test(label),
      };
    });
  });
  if (links.length === 0) return { agentToken: tokens[0]! };
  if (links.length === 1) {
    const [link] = links;
    return link.origin ? { agentToken: tokens[0]!, portalUrl: link.origin } : undefined;
  }
  if (links.some((link) => link.official)) return { agentToken: tokens[0]!, portalUrl: officialOrigin };
  const labelledLinks = links.filter((link) => link.labelled);
  const candidates = labelledLinks.length ? labelledLinks : links;
  const origins = new Set(candidates.map((link) => link.origin));
  if (origins.has(undefined) || origins.size !== 1) return undefined;
  const [portalUrl] = origins;
  return { agentToken: tokens[0]!, portalUrl };
}
