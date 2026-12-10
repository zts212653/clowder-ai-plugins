import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { type MemoryCueDocumentWindowRequest, memoryCueDocumentWindowRequestSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type Database from 'better-sqlite3';
import type { PublishedDocumentSnapshot, PublishedDocumentSource } from '../../indexer/PublishedDocumentSource.js';

export type PublishedProjectCueSource = Pick<PublishedDocumentSource, 'snapshot'>;

export const MAX_CANONICAL_PROJECT_DOCUMENT_CONTENT_CHARS = 4_000;

export interface CanonicalProjectDocument {
  readonly content: string;
  readonly revision: string;
  readonly sourcePath: string;
}

export interface CanonicalProjectDocumentWindow {
  readonly content: string;
  readonly contentTruncated: boolean;
  readonly contentRange: { start: number; end: number; total: number; unit: 'utf16_code_unit' };
  readonly nextOffset: number | null;
  readonly location: { status: 'start' | 'offset' | 'matched' | 'not_found'; matchOffset?: number };
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export async function readCanonicalProjectDocument(
  projectRoot: string,
  sourcePath: string | undefined,
  published?: Pick<PublishedDocumentSnapshot, 'read'>,
): Promise<CanonicalProjectDocument | null> {
  if (!sourcePath || isAbsolute(sourcePath) || sourcePath.includes('\\')) return null;
  const root = resolve(projectRoot);
  const candidate = resolve(root, sourcePath);
  if (!isContained(root, candidate)) return null;
  try {
    if (published) {
      const content = await published.read(sourcePath);
      if (content === null) return null;
      const revision = `sha256:${createHash('sha256').update(sourcePath).update('\0').update(content).digest('hex')}`;
      return { content, revision, sourcePath };
    }
    const physicalRoot = await realpath(root);
    const physicalCandidate = await realpath(candidate);
    if (!isContained(physicalRoot, physicalCandidate)) return null;
    const content = await readFile(physicalCandidate, 'utf8');
    const revision = `sha256:${createHash('sha256').update(sourcePath).update('\0').update(content).digest('hex')}`;
    return { content, revision, sourcePath };
  } catch {
    return null;
  }
}

export function canonicalProjectDocumentWindow(
  content: string,
  request: MemoryCueDocumentWindowRequest = {},
): CanonicalProjectDocumentWindow {
  const window = memoryCueDocumentWindowRequestSchema.parse(request);
  let start = Math.min(window.offset ?? 0, content.length);
  let location: CanonicalProjectDocumentWindow['location'] = {
    status: window.offset === undefined ? 'start' : 'offset',
  };
  if (window.query !== undefined) {
    const literal = window.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(literal, 'iu').exec(content);
    if (match) {
      start = Math.max(0, match.index - 200);
      location = { status: 'matched', matchOffset: match.index };
    } else location = { status: 'not_found' };
  }
  const end = Math.min(start + MAX_CANONICAL_PROJECT_DOCUMENT_CONTENT_CHARS, content.length);
  return {
    content: content.slice(start, end),
    contentTruncated: start > 0 || end < content.length,
    contentRange: { start, end, total: content.length, unit: 'utf16_code_unit' },
    nextOffset: end < content.length ? end : null,
    location,
  };
}

export async function readIndexedProjectCue(
  db: Database.Database,
  docsRoot: string,
  input: { anchor: string; revision: string; window?: MemoryCueDocumentWindowRequest },
  published?: PublishedProjectCueSource,
) {
  const { anchor } = input;
  const decision = /^ADR-\d{3}$/.test(anchor);
  const forgotten = { status: 'not_available', invalidationReason: 'source_forgotten' } as const;
  if (!decision && !/^F\d{3,}$/.test(anchor)) return forgotten;
  const document = db.prepare<[string], {
    kind: string;
    status: string;
    title: string;
    summary: string | null;
    source_path: string | null;
    superseded_by: string | null;
  }>('SELECT kind,status,title,summary,source_path,superseded_by FROM evidence_docs WHERE anchor=?').get(anchor);
  if (!document) return forgotten;
  if (document.status === 'superseded' || document.superseded_by) {
    return { status: 'not_available', invalidationReason: 'superseded' } as const;
  }
  const path = document.source_path;
  if (!path || document.kind !== (decision ? 'decision' : 'feature') ||
    ['invalidated', 'retired', 'archived'].includes(document.status) ||
    (decision ? !/^decisions\/[^/]+\.md$/.test(path) : !path.startsWith(`features/${anchor}-`) ||
      !/^features\/F\d{3,}-[^/]+\.md$/.test(path))) return forgotten;

  const source = await readCanonicalProjectDocument(docsRoot, path, await published?.snapshot());
  if (!source) return forgotten;
  if (source.revision !== input.revision) return { status: 'not_available', invalidationReason: 'source_corrected' } as const;
  if (decision) {
    const header = source.content.slice(0, 2_000);
    const frontmatter = header.match(/^---\n([\s\S]*?)\n---/u)?.[1] ?? '';
    if (!/^status:\s*accepted(?:\s|$)/imu.test(frontmatter) &&
      !/^(?:>\s*)?(?:\*\*)?Status(?:\*\*)?:\s*accepted(?:\s|$)/imu.test(header)) return forgotten;
  }
  return {
    status: 'ok' as const,
    payload: {
      anchor,
      ...(decision ? { accepted: true } : {}),
      title: document.title,
      summary: document.summary ?? undefined,
      sourcePath: source.sourcePath,
      sourceRevision: source.revision,
      ...canonicalProjectDocumentWindow(source.content, input.window),
    },
  };
}
