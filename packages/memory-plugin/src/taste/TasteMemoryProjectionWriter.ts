import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { TasteMemoryOwnerAction } from '@clowder-ai/plugin-memory-contract/taste';
import { parseDocument } from 'yaml';
import {
  type GitTastePublicationInput,
  type GitTastePublicationOptions,
  isTastePublicationIndeterminateError,
  publishTasteProjection,
} from './GitTastePublisher.js';
import { type PublishableTasteRepository, resolveCanonicalTasteRoot } from './TasteRepository.js';
import { projectTasteIndex } from './taste-index-projection.js';
import { parseTasteVignette, type TasteDecisionPayload, type TasteMemoryVisibility } from './TasteMemoryReader.js';
import { serializeTasteFrontmatter } from './taste-frontmatter-serialization.js';
import { validTasteSourcePath } from './taste-memory-identity.js';
import {
  atomicWriteContainedTasteFile,
  hasLocalTasteTombstoneSync,
  readContainedTasteFileSync,
  removeContainedTasteFile,
  TasteLocalPathBoundaryError,
  tasteTombstonePath,
} from './taste-local-storage.js';

export class TasteMemoryMutationError extends Error {
  constructor(readonly code: 'not_available' | 'stale_revision' | 'source_unavailable') {
    super(code);
    this.name = 'TasteMemoryMutationError';
  }
}

export interface TasteMemoryProjectionResult {
  sourcePath: string;
  revision: string | null;
  status: 'active' | 'retired' | 'forgotten';
}

type PublishProjection = (
  input: GitTastePublicationInput,
  options?: GitTastePublicationOptions,
) => Promise<{ commitSha: string; alreadyPublished: boolean }>;

export class TasteMemoryProjectionWriter {
  constructor(
    private readonly repository: PublishableTasteRepository,
    private readonly options: {
      publishProjection?: PublishProjection;
      publicationOptions?: GitTastePublicationOptions;
      assertPrivateWriteCurrent?: () => Promise<void>;
    } = {},
  ) {}

  async readCurrent(sourcePath: string): Promise<{
    revision: string;
    status: 'active' | 'retired';
    payload: TasteDecisionPayload;
  } | null> {
    if (!validTasteSourcePath(sourcePath)) return null;
    if (sourcePath.startsWith('docs/')) {
      const localPublicRoot = this.repository.localPublicRoot?.();
      if (localPublicRoot) {
        if (existsSync(localPublicRoot)) {
          const canonicalLocal = realpathSync(localPublicRoot);
          const localContent = readCanonicalFile(canonicalLocal, sourcePath);
          if (localContent !== null) {
            const parsed = parseForSource(localContent, sourcePath, true);
            return parsed ? { revision: revisionOf(localContent), status: parsed.status, payload: parsed.payload } : null;
          }
          if (hasLocalTasteTombstoneSync(canonicalLocal, sourcePath)) return null;
        }
        if (this.repository.publishedSnapshot) {
          const snapshot = await this.repository.publishedSnapshot();
          const content = await snapshot?.read(sourcePath);
          if (content == null) return null;
          const parsed = parseForSource(content, sourcePath, true);
          return parsed ? { revision: revisionOf(content), status: parsed.status, payload: parsed.payload } : null;
        }
        return null;
      }
      if (this.repository.publishedSnapshot) {
        const snapshot = await this.repository.publishedSnapshot();
        const content = await snapshot?.read(sourcePath);
        if (content == null) return null;
        const parsed = parseForSource(content, sourcePath, true);
        return parsed ? { revision: revisionOf(content), status: parsed.status, payload: parsed.payload } : null;
      }
    }
    const privateRoot = sourcePath.startsWith('private/') ? this.repository.privateRoot?.() : undefined;
    const root = realpathSync(privateRoot ?? (await resolveCanonicalTasteRoot(this.repository)));
    const content = readCanonicalFile(root, sourcePath);
    if (content === null) return null;
    const parsed = parseForSource(content, sourcePath, true);
    return parsed ? { revision: revisionOf(content), status: parsed.status, payload: parsed.payload } : null;
  }

  async apply(input: {
    ownerUserId: string;
    sourcePath: string;
    command: TasteMemoryOwnerAction;
    knownTargetRevision?: string;
    recordTargetRevision: (revision: string | null) => Promise<void>;
  }): Promise<TasteMemoryProjectionResult> {
    if (!validTasteSourcePath(input.sourcePath)) throw new TasteMemoryMutationError('not_available');
    if (input.sourcePath.startsWith('docs/taste/vignettes/')) {
      const localPublicRoot = this.repository.localPublicRoot?.();
      return localPublicRoot ? this.applyLocalPublic(localPublicRoot, input) : this.applyPublic(input);
    }
    return this.applyPrivate(input);
  }

  private async applyLocalPublic(
    localPublicRoot: string,
    input: {
      ownerUserId: string;
      sourcePath: string;
      command: TasteMemoryOwnerAction;
      knownTargetRevision?: string;
      recordTargetRevision: (revision: string | null) => Promise<void>;
    },
  ): Promise<TasteMemoryProjectionResult> {
    mkdirSync(localPublicRoot, { recursive: true });
    const canonicalRoot = realpathSync(localPublicRoot);
    const recordTargetRevision = async (revision: string | null) => {
      await input.recordTargetRevision(revision);
      await this.options.assertPrivateWriteCurrent?.();
    };
    const localCurrent = readCanonicalFile(canonicalRoot, input.sourcePath);
    if (localCurrent !== null) {
      const result = await projectInRoot(canonicalRoot, { ...input, recordTargetRevision });
      return result.projection;
    }

    const tombstoneRelPath = tasteTombstonePath(input.sourcePath);
    const exactTombstone = tasteTombstone(input.ownerUserId, input.sourcePath, input.command);
    const existingTombstone = readCanonicalFile(canonicalRoot, tombstoneRelPath);
    if (input.command.action === 'hard_forget') {
      if (
        existingTombstone === exactTombstone ||
        existingTombstone === tasteTombstone(input.ownerUserId, input.sourcePath, input.command, 0)
      ) {
        await recordTargetRevision(null);
        projectIndexFile(canonicalRoot, input.sourcePath, null);
        return { sourcePath: input.sourcePath, revision: null, status: 'forgotten' };
      }
      if (existingTombstone !== null) throw new TasteMemoryMutationError('not_available');
    } else if (existingTombstone !== null) {
      throw new TasteMemoryMutationError('not_available');
    }

    // Copy-on-write / local tombstone for read-only Git-published vignettes without pushing to origin/main.
    const snapshot = await this.repository.publishedSnapshot?.();
    const snapshotContent = await snapshot?.read(input.sourcePath);
    if (snapshotContent == null) throw new TasteMemoryMutationError('not_available');
    const currentRevision = revisionOf(snapshotContent);
    if (input.command.action === 'hard_forget') {
      if (currentRevision !== input.command.expectedRevision) throw new TasteMemoryMutationError('stale_revision');
      const parsed = parseForSource(snapshotContent, input.sourcePath, true);
      if (!parsed) throw new TasteMemoryMutationError('source_unavailable');
      await recordTargetRevision(null);
      writeCanonicalFile(canonicalRoot, tombstoneRelPath, exactTombstone);
      projectIndexFile(canonicalRoot, input.sourcePath, null);
      return { sourcePath: input.sourcePath, revision: null, status: 'forgotten' };
    }
    if (input.knownTargetRevision && currentRevision === input.knownTargetRevision) {
      const parsed = parseForSource(snapshotContent, input.sourcePath, true);
      if (!parsed) throw new TasteMemoryMutationError('source_unavailable');
      await recordTargetRevision(currentRevision);
      projectIndexFile(canonicalRoot, input.sourcePath, parsed.status === 'active' ? parsed.payload : null);
      return { sourcePath: input.sourcePath, revision: currentRevision, status: parsed.status };
    }
    if (currentRevision !== input.command.expectedRevision) throw new TasteMemoryMutationError('stale_revision');
    const parsed = parseForSource(snapshotContent, input.sourcePath, true);
    if (!parsed || parsed.status !== 'active') throw new TasteMemoryMutationError('not_available');
    const next = mutateTasteContent(snapshotContent, input.command);
    const nextParsed = parseForSource(next, input.sourcePath, true);
    if (!nextParsed) throw new TasteMemoryMutationError('source_unavailable');
    const nextRevision = revisionOf(next);
    await recordTargetRevision(nextRevision);
    writeCanonicalFile(canonicalRoot, input.sourcePath, next);
    projectIndexFile(canonicalRoot, input.sourcePath, nextParsed.status === 'active' ? nextParsed.payload : null);
    return { sourcePath: input.sourcePath, revision: nextRevision, status: nextParsed.status };
  }

  private async applyPublic(input: {
    ownerUserId: string;
    sourcePath: string;
    command: TasteMemoryOwnerAction;
    knownTargetRevision?: string;
    recordTargetRevision: (revision: string | null) => Promise<void>;
  }): Promise<TasteMemoryProjectionResult> {
    let projected: TasteMemoryProjectionResult | null = null;
    const tombstonePath = tasteTombstonePath(input.sourcePath);
    const files =
      input.command.action === 'hard_forget'
        ? [input.sourcePath, 'docs/taste/index.md', tombstonePath]
        : [input.sourcePath, 'docs/taste/index.md'];
    const publicationInput: GitTastePublicationInput = {
      sourceRoot: this.repository.gitCheckoutRoot(),
      branchSuffix: input.command.requestId,
      commitMessage: `taste(F321): ${input.command.action} ${basename(input.sourcePath)}\n\nWhy: apply an owner-approved, revision-bound Taste lifecycle action without rewriting source conversation history.`,
      filesToCommit: files,
      materialize: async (checkoutRoot) => {
        const result = await projectInRoot(checkoutRoot, input);
        projected = result.projection;
        return result.changed ? 'changed' : 'already-published';
      },
    };
    await (this.options.publishProjection ?? publishTasteProjection)(publicationInput, this.options.publicationOptions);
    if (!projected) throw new Error('Taste publisher returned without materializing a projection');
    return projected;
  }

  private async applyPrivate(input: {
    ownerUserId: string;
    sourcePath: string;
    command: TasteMemoryOwnerAction;
    knownTargetRevision?: string;
    recordTargetRevision: (revision: string | null) => Promise<void>;
  }): Promise<TasteMemoryProjectionResult> {
    const root = this.repository.privateRoot?.() ?? (await resolveCanonicalTasteRoot(this.repository));
    const result = await projectInRoot(root, {
      ...input,
      recordTargetRevision: async (revision) => {
        await input.recordTargetRevision(revision);
        await this.options.assertPrivateWriteCurrent?.();
      },
    });
    return result.projection;
  }
}

export { isTastePublicationIndeterminateError };

async function projectInRoot(
  root: string,
  input: {
    ownerUserId: string;
    sourcePath: string;
    command: TasteMemoryOwnerAction;
    knownTargetRevision?: string;
    recordTargetRevision: (revision: string | null) => Promise<void>;
  },
): Promise<{ changed: boolean; projection: TasteMemoryProjectionResult }> {
  const canonicalRoot = realpathSync(root);
  const tombstoneRelPath = tasteTombstonePath(input.sourcePath);
  const exactTombstone = tasteTombstone(input.ownerUserId, input.sourcePath, input.command);
  if (input.command.action === 'hard_forget') {
    await input.recordTargetRevision(null);
    return projectHardForget(canonicalRoot, input.sourcePath, tombstoneRelPath, exactTombstone, input);
  }
  const current = readCanonicalFile(canonicalRoot, input.sourcePath);
  if (current === null) throw new TasteMemoryMutationError('not_available');
  const currentRevision = revisionOf(current);
  if (input.knownTargetRevision && currentRevision === input.knownTargetRevision) {
    const parsed = parseForSource(current, input.sourcePath, true);
    if (!parsed) throw new TasteMemoryMutationError('source_unavailable');
    await input.recordTargetRevision(currentRevision);
    const indexChanged = projectIndexFile(
      canonicalRoot,
      input.sourcePath,
      parsed.status === 'active' ? parsed.payload : null,
    );
    return {
      changed: indexChanged,
      projection: { sourcePath: input.sourcePath, revision: currentRevision, status: parsed.status },
    };
  }
  if (currentRevision !== input.command.expectedRevision) throw new TasteMemoryMutationError('stale_revision');
  const parsed = parseForSource(current, input.sourcePath, true);
  if (!parsed || parsed.status !== 'active') throw new TasteMemoryMutationError('not_available');
  const next = mutateTasteContent(current, input.command);
  const nextParsed = parseForSource(next, input.sourcePath, true);
  if (!nextParsed) throw new TasteMemoryMutationError('source_unavailable');
  const nextRevision = revisionOf(next);
  await input.recordTargetRevision(nextRevision);
  const fileChanged = next !== current;
  if (fileChanged) writeCanonicalFile(canonicalRoot, input.sourcePath, next);
  const indexChanged = projectIndexFile(
    canonicalRoot,
    input.sourcePath,
    nextParsed.status === 'active' ? nextParsed.payload : null,
  );
  return {
    changed: fileChanged || indexChanged,
    projection: { sourcePath: input.sourcePath, revision: nextRevision, status: nextParsed.status },
  };
}

function projectHardForget(
  root: string,
  sourceRelPath: string,
  tombstoneRelPath: string,
  exactTombstone: string,
  input: { ownerUserId: string; sourcePath: string; command: TasteMemoryOwnerAction },
): { changed: boolean; projection: TasteMemoryProjectionResult } {
  const current = readCanonicalFile(root, sourceRelPath);
  const existingTombstone = readCanonicalFile(root, tombstoneRelPath);
  if (current === null) {
    // Accept only the two emitted serializations, retaining every owner/request/
    // revision field and leaving existing compact tombstones byte-for-byte intact.
    if (
      existingTombstone !== exactTombstone &&
      existingTombstone !== tasteTombstone(input.ownerUserId, input.sourcePath, input.command, 0)
    )
      throw new TasteMemoryMutationError('not_available');
    const indexChanged = projectIndexFile(root, input.sourcePath, null);
    return {
      changed: indexChanged,
      projection: { sourcePath: input.sourcePath, revision: null, status: 'forgotten' },
    };
  }
  if (revisionOf(current) !== input.command.expectedRevision) throw new TasteMemoryMutationError('stale_revision');
  const parsed = parseForSource(current, input.sourcePath, true);
  if (!parsed) throw new TasteMemoryMutationError('source_unavailable');
  writeCanonicalFile(root, tombstoneRelPath, exactTombstone);
  removeCanonicalFile(root, sourceRelPath);
  projectIndexFile(root, input.sourcePath, null);
  return { changed: true, projection: { sourcePath: input.sourcePath, revision: null, status: 'forgotten' } };
}

function mutateTasteContent(
  content: string,
  command: Exclude<TasteMemoryOwnerAction, { action: 'hard_forget' }>,
): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---([\s\S]*)$/.exec(content);
  if (!match) throw new TasteMemoryMutationError('source_unavailable');
  const document = parseDocument(match[1]);
  if (document.errors.length > 0) throw new TasteMemoryMutationError('source_unavailable');
  applyTasteCommand(document, command);
  const next = serializeTasteFrontmatter(document, match[2]);
  // Never publish a re-serialization that a reader would see differently, or that the commit guard rejects.
  if (next === undefined) throw new TasteMemoryMutationError('source_unavailable');
  return next;
}

function applyTasteCommand(
  document: ReturnType<typeof parseDocument>,
  command: Exclude<TasteMemoryOwnerAction, { action: 'hard_forget' }>,
): void {
  if (command.action === 'confirm_takeaway') {
    document.set('takeaway', command.takeaway);
    return;
  }
  if (command.action === 'retire') {
    document.set('status', 'retired');
    return;
  }
  applyTasteCorrectionPatch(document, command.patch);
}

function applyTasteCorrectionPatch(
  document: ReturnType<typeof parseDocument>,
  patch: Extract<TasteMemoryOwnerAction, { action: 'correct' }>['patch'],
): void {
  if (patch.takeaway === null) document.delete('takeaway');
  else if (patch.takeaway !== undefined) document.set('takeaway', patch.takeaway);
  if (patch.quotes !== undefined) document.set('quotes', patch.quotes);
  if (patch.scene !== undefined) document.set('scene', patch.scene);
  if (patch.tags !== undefined) document.set('tags', patch.tags);
  if (patch.dimension !== undefined) document.set('dimension', patch.dimension);
}

function projectIndexFile(root: string, sourcePath: string, payload: TasteDecisionPayload | null): boolean {
  if (!sourcePath.startsWith('docs/taste/vignettes/')) return false;
  const indexRelPath = 'docs/taste/index.md';
  const current = readCanonicalFile(root, indexRelPath);
  const next = projectTasteIndex(current, sourcePath, payload);
  if (current === next) return false;
  writeCanonicalFile(root, indexRelPath, next);
  return true;
}

function parseForSource(content: string, sourcePath: string, includeRetired: boolean) {
  const visibility: TasteMemoryVisibility = sourcePath.startsWith('private/') ? 'private' : 'public';
  return parseTasteVignette(content, visibility, includeRetired);
}

function readCanonicalFile(root: string, relativePath: string): string | null {
  try {
    return readContainedTasteFileSync(root, relativePath);
  } catch (error) {
    if (error instanceof TasteLocalPathBoundaryError) {
      throw new TasteMemoryMutationError('source_unavailable');
    }
    throw error;
  }
}

function writeCanonicalFile(root: string, relativePath: string, content: string): void {
  try {
    atomicWriteContainedTasteFile(root, relativePath, content);
  } catch (error) {
    if (error instanceof TasteLocalPathBoundaryError) {
      throw new TasteMemoryMutationError('source_unavailable');
    }
    throw error;
  }
}

function removeCanonicalFile(root: string, relativePath: string): void {
  try {
    removeContainedTasteFile(root, relativePath);
  } catch (error) {
    if (error instanceof TasteLocalPathBoundaryError) {
      throw new TasteMemoryMutationError('source_unavailable');
    }
    throw error;
  }
}

function revisionOf(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function tasteTombstone(
  ownerUserId: string,
  sourcePath: string,
  command: TasteMemoryOwnerAction,
  indent: 0 | 2 = 2,
): string {
  return `${JSON.stringify(
    {
      v: 1,
      kind: 'taste-memory-forget-tombstone',
      ownerDigest: createHash('sha256').update(ownerUserId).digest('hex'),
      sourcePath,
      requestId: command.requestId,
      expectedRevision: command.expectedRevision,
    },
    null,
    indent,
  )}\n`;
}
