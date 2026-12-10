import { publishedEvidenceSourceDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { MemoryHostPorts } from '../host-port.js';
import type { ProjectDocumentIndex } from '../indexer/ProjectDocumentIndex.js';

const unavailable = { status: 503, error: 'Published source unavailable' } as const;

export async function dispatchPublishedEvidenceSource(
  documents: Pick<ProjectDocumentIndex, 'readPublishedSource'> | undefined,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  owner: string,
  value: unknown,
) {
  const { input } = publishedEvidenceSourceDispatchSchema.parse(value);
  const { anchor, sourceHash, startLine, endLine, charOffset } = input;
  const caller = await source.caller();
  if (caller.viewer.type !== 'user' || caller.userId !== owner || !caller.privateOwnerAccess)
    return { status: 403, error: 'Source is not accessible' } as const;
  if (!documents) return unavailable;
  try {
    await source.assertCurrent();
    const published = await documents.readPublishedSource(anchor, sourceHash);
    await source.assertCurrent();
    if (published.status === 'not_configured') return unavailable;
    if (published.status !== 'ready') return {
      status: published.status === 'source_changed' ? 409 : 404,
      error: published.status,
      hint: 'Search again and read the current source; the previous quote was not substituted.',
    } as const;
    const lines = published.content.split(/\r?\n/u);
    if (startLine > lines.length || charOffset > lines[startLine - 1]!.length)
      return { status: 400, error: 'Slice starts beyond source' } as const;
    const selected: string[] = [];
    let available = 20_000;
    let next: { startLine: number; charOffset: number } | undefined;
    for (let line = startLine; line <= Math.min(endLine, lines.length); line++) {
      const offset = line === startLine ? charOffset : 0;
      const prefix = line + ': ';
      if (available <= prefix.length) {
        next = { startLine: line, charOffset: offset };
        break;
      }
      const sourceLine = lines[line - 1]!;
      const text = sourceLine.slice(offset, offset + available - prefix.length);
      selected.push(prefix + text);
      available -= prefix.length + text.length + 1;
      if (offset + text.length < sourceLine.length) {
        next = { startLine: line, charOffset: offset + text.length };
        break;
      }
    }
    if (!next && endLine < lines.length) next = { startLine: endLine + 1, charOffset: 0 };
    return {
      sourceHash, sourceVersion: published.revision, sourcePath: published.sourcePath, authorizationPath: published.authorizationPath,
      text: selected.join('\n'), ...(next ? { next } : {}),
    };
  } catch {
    return { status: 503, error: 'Published source read unavailable' } as const;
  }
}
