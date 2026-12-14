import { defaultIssueCreateUrl } from './config.js';

let allowedOrigins = new Set([new URL(defaultIssueCreateUrl).origin]);

function origins(values: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const value of values) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('允许的来源必须是 HTTPS 地址且不含认证信息、查询参数或片段');
    }
    result.add(url.origin);
  }
  return result;
}

/** Replace the allow-list whenever the configured CodeHub destination changes. */
export function configureAllowedOrigins(values: readonly string[]): void {
  allowedOrigins = origins(values);
}

/** Deterministic local filtering. Images require human inspection; this is not an OCR guarantee. */
export function sanitize(text: string, roots: readonly string[] = [], originsOverride?: readonly string[]): string {
  const allow = originsOverride ? origins(originsOverride) : allowedOrigins;
  let result = text.slice(0, 128_000);
  for (const root of [...roots].filter(Boolean).sort((a, b) => b.length - a.length)) {
    result = result.replace(new RegExp(escape(root), 'gi'), '[PROJECT]');
  }
  return result
    .replace(/-----BEGIN [^-\r\n]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [^-\r\n]+-----/g, '[REDACTED]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, '[REDACTED]')
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization|cookie|[\w-]*(?:session|invocation)[\w-]*)["']?\s*[:=]\s*)(?!\[REDACTED\])["']?[^\s,"';&}\]]+["']?/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/https?:\/\/[^\s<>"']+/gi, raw => {
      try {
        const url = new URL(raw);
        // Credentials, non-TLS schemes, look-alike hosts and every unconfigured
        // origin are rejected as a whole instead of being partially echoed.
        if (url.protocol !== 'https:' || url.username || url.password || !allow.has(url.origin)) return '[URL]';
        return `${url.origin}${url.pathname}`;
      } catch { return '[URL]'; }
    })
    .replace(/(["'])(?:[A-Z]:[\\/]|%(?:USERPROFILE|(?:LOCAL)?APPDATA)%)[^"'\r\n]*\1/gi, '$1[PATH]$1')
    .replace(/[A-Z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/<>:"'\r\n]+(?=[\\/]|$|[\r\n"'])/gi, '[HOME]')
    .replace(/%(?:USERPROFILE|(?:LOCAL)?APPDATA)%(?:[\\/][^<>"'\r\n]*)?/gi, '[PATH]')
    .replace(/\/(?:Users|home)\/[^/\s]+/g, '[HOME]')
    .replace(/\b[A-Z]:[\\/][^\s<>"']+/gi, '[PATH]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[ID]');
}

export function sanitizeThreadText(value: string, projectRef: string, threadId: string, threadUrl: string) {
  return sanitize(value.replaceAll(threadUrl, '[会话链接]').replaceAll(threadId, '[会话 ID]'), [projectRef]);
}

function escape(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
