import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { matterReadRefSchema, messageReadRefSchema } from '@clowder-ai/plugin-memory-contract/matter';

export function sourceFileExists(root: string, path: string): boolean {
  try {
    const directory = realpathSync(root);
    const actual = realpathSync(resolve(directory, path));
    return isWithin(directory, actual);
  } catch {
    return false;
  }
}

export function gatherDiskAnchors({ docsRoot, roadmapPath }: { docsRoot: string; roadmapPath?: string }): Set<string> | undefined {
  if (!roadmapPath) return undefined;
  const local = roadmapPath.replace(/^docs[\\/]/u, '');
  if (!sourceFileExists(docsRoot, local)) return undefined;
  const features = sourceFileExists(docsRoot, 'features') ? readdirSync(resolve(docsRoot, 'features')) : [];
  const rows = readFileSync(resolve(docsRoot, local), 'utf8').matchAll(/\|\s*(F\d{3})\s*\|/gu);
  return new Set([
    ...features.flatMap((file) => file.match(/^(F\d{3})\b/u)?.[1] ?? []),
    ...Array.from(rows, (row) => row[1]!),
  ]);
}

export function readMarkerStatus(docsRoot: string): Array<{ status: string }> {
  if (!sourceFileExists(docsRoot, 'markers')) return [];
  const root = resolve(docsRoot, 'markers');
  return readdirSync(root, { withFileTypes: true }).flatMap((file) => {
    if (!file.isFile() || !file.name.endsWith('.yaml')) return [];
    try {
      const raw: unknown = parseYaml(readFileSync(resolve(root, file.name), 'utf8'));
      if (raw && typeof raw === 'object' && 'status' in raw && typeof raw.status === 'string') return [{ status: raw.status }];
    } catch {
      return [];
    }
    return [];
  });
}

const fileReadRef = z.object({
  kind: z.literal('file'),
  path: z.string().min(1).max(4096),
  startLine: z.coerce.number().int().positive(),
  endLine: z.coerce.number().int().positive().optional(),
  charOffset: z.coerce.number().int().nonnegative().optional(),
  expectedRevision: z.string().min(1).max(300).optional(),
});
const readRef = z.discriminatedUnion('kind', [fileReadRef, messageReadRefSchema, matterReadRefSchema]);
const drill = z.object({ tool: z.string(), params: z.record(z.unknown()).optional() });

export function getEvidenceReadRef(input: { kind: string; sourcePath: string | null; docsRoot: string; drillDown: unknown }) {
  if (input.drillDown) {
    const parsed = drill.safeParse(input.drillDown);
    if (!parsed.success) return undefined;
    const { tool, params = {} } = parsed.data;
    const explicit = tool === 'cat_cafe_read_memory' ? params.ref
      : tool === 'cat_cafe_read_file_slice' ? { kind: 'file', ...params }
        : (tool === 'cat_cafe_get_message' || tool === 'cat_cafe_get_thread_context') && params.messageId
          ? { kind: 'message', messageId: params.messageId, threadId: params.threadId,
            contextCount: Number(params.contextCount ?? params.before ?? 0) || undefined }
          : undefined;
    const parsedRef = readRef.safeParse(explicit);
    if (tool === 'cat_cafe_get_thread_context' && Number(params.before ?? 0) !== Number(params.after ?? 0)) return undefined;
    return parsedRef.success ? parsedRef.data : undefined;
  }
  if (!input.sourcePath || ['session', 'thread', 'diary'].includes(input.kind)) return undefined;
  const absolute = resolve(input.docsRoot, input.sourcePath);
  if (!isWithin(input.docsRoot, absolute)) return undefined;
  const local = relative(input.docsRoot, absolute).split(/[\\/]+/u).join('/');
  const path = basename(input.docsRoot) === 'docs' && !local.startsWith('docs/') ? `docs/${local}` : local;
  return { kind: 'file' as const, path, startLine: 1, endLine: 120 };
}

function isWithin(root: string, absolute: string): boolean {
  const subPath = relative(root, absolute);
  return Boolean(subPath) && !isAbsolute(subPath) && subPath !== '..' && !subPath.startsWith('..' + sep);
}
