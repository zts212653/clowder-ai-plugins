import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export interface HostPolicyAssets {
  bridgePath: string;
  policyCssPath: string;
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "worker-src 'none'",
  "child-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function sha256Sri(bytes: Uint8Array): string {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function withoutUpstreamPolicy(html: string): string {
  if (!html.includes('</head>')) throw new Error('renderer index has no closing head element');
  if (html.includes('http://') || html.includes('https://')) {
    throw new Error('renderer index contains an external URL before policy injection');
  }
  return html.replace(
    /<meta\b(?=[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'])[^>]*>\s*/giu,
    '',
  );
}

function insertPolicy(html: string, policy: string): string {
  const firstScript = html.indexOf('<script');
  if (firstScript >= 0) return `${html.slice(0, firstScript)}${policy}${html.slice(firstScript)}`;
  return html.replace('</head>', `${policy}</head>`);
}

export function injectHostPolicy(html: string, assets: HostPolicyAssets): string {
  const stripped = withoutUpstreamPolicy(html);
  const policy = [
    `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">`,
    `<link rel="stylesheet" href="${assets.policyCssPath}">`,
    `<script type="module" src="${assets.bridgePath}"></script>`,
  ].join('');
  return insertPolicy(stripped, policy);
}

/** Preview surfaces carry the same CSP but no Host bridge script: the preview
 * protocol is bundled into the renderer itself. */
export function injectPreviewPolicy(html: string, assets: { policyCssPath: string }): string {
  const stripped = withoutUpstreamPolicy(html);
  const policy = [
    `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">`,
    `<link rel="stylesheet" href="${assets.policyCssPath}">`,
  ].join('');
  return insertPolicy(stripped, policy);
}

const FORBIDDEN_PACK_PATTERNS: readonly RegExp[] = [
  /(^|\/)ee(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)(main|preload)(\/|$)/i,
  /(^|\/)electron(?:[./-]|$)/i,
  /(^|\/)upstream-source(\/|$)/i,
  /(^|\/)(?:\.env(?:\.|$)|credentials?(?:\.|\/|$)|secrets?(?:\.|\/|$))/i,
];

export function assertPackEntries(entries: readonly string[]): void {
  for (const rawEntry of entries) {
    const entry = rawEntry.replaceAll('\\', '/');
    if (
      entry.startsWith('/') ||
      entry.split('/').includes('..') ||
      FORBIDDEN_PACK_PATTERNS.some((pattern) => pattern.test(entry))
    ) {
      throw new Error(`forbidden pack entry: ${rawEntry}`);
    }
  }
}

const STATIC_MODULE_REFERENCE =
  /\b(?:import|export)\s*(?:[^"'();]*?\bfrom\s*)?["']([^"']+)["']/gu;
const DYNAMIC_MODULE_REFERENCE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu;
const HTML_ASSET_REFERENCE = /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']([^"']+)["']/giu;

/** Every module/asset reference emitted by Vite for a built surface. */
export function previewModuleReferences(source: string): string[] {
  const references = new Set<string>();
  for (const pattern of [STATIC_MODULE_REFERENCE, DYNAMIC_MODULE_REFERENCE, HTML_ASSET_REFERENCE]) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) references.add(match[1]!);
  }
  return [...references];
}

/**
 * Walk the packed preview's module graph and fail when any emitted chunk is
 * absent. Vite emits format surfaces (PPTX/DOCX/XLSX/PDF) as separate dynamic
 * chunks, so checking only index.html cannot prove the package is loadable.
 */
export function assertPreviewModuleClosure(
  entry: string,
  files: ReadonlyMap<string, string>,
): void {
  const pending = [entry];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const from = pending.pop()!;
    if (seen.has(from)) continue;
    seen.add(from);
    const source = files.get(from);
    if (source === undefined) throw new Error(`preview entry is missing: ${from}`);
    if (!from.endsWith('.js') && !from.endsWith('.mjs') && !from.endsWith('.html')) continue;
    for (const raw of previewModuleReferences(source)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/iu.test(raw)) {
        throw new Error(`preview asset is not relative: ${raw} (from ${from})`);
      }
      // Ignore non-relative bare strings: minified template fragments can look
      // like imports, while every emitted Vite chunk is a relative literal.
      if (!/^\.{1,2}\//u.test(raw)) continue;
      const specifier = raw.split(/[?#]/u, 1)[0]!;
      const target = posix.normalize(posix.join(posix.dirname(from), specifier));
      if (target === '..' || target.startsWith('../')) {
        throw new Error(`preview asset escapes the package: ${raw} (from ${from})`);
      }
      if (!files.has(target)) {
        throw new Error(`preview asset is missing: ${target} (from ${from})`);
      }
      pending.push(target);
    }
  }
}
