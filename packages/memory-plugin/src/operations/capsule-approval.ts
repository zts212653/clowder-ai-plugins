import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  capsuleApprovalSchema,
  type CapsuleApprovalResult,
} from '@clowder-ai/plugin-memory-contract/profile';
import type { openMemoryStorage } from '../open-memory-storage.js';
import type { FileProfileRepository } from '../profile/FileProfileRepository.js';
import { atomicWriteUtf8 } from '../profile/atomic-profile-write.js';
import { renderUserCapsuleSection } from '../profile/profile-contract.js';
import { profileRevisionOf } from '../profile/profile-revision.js';

export async function dispatchCapsuleApproval(
  repository: FileProfileRepository,
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'runWrite'>,
  source: { caller(): Promise<{ userId: string; viewer: { type: 'cat' | 'user' } }>; assertCurrent(): Promise<void> },
  value: unknown,
): Promise<CapsuleApprovalResult> {
  const { input } = capsuleApprovalSchema.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user') throw new Error('profile_owner_scope_required');
  if (profileRevisionOf(input.beforeContent) !== input.expectedRevision) return { outcome: 'stale_revision' };
  try {
    if (!renderUserCapsuleSection(input.afterContent)) return { outcome: 'invalid_content' };
  } catch {
    return { outcome: 'invalid_content' };
  }
  return storage.runWrite(async () => {
    await source.assertCurrent();
    if (input.step === 'content') {
      const current = repository.readCapsule(userId)?.content ?? '';
      if (profileRevisionOf(current) !== input.expectedRevision) {
        return { outcome: input.recovering && current === input.afterContent ? 'written' : 'stale_revision' };
      }
      const target = repository.capsulePath(userId);
      mkdirSync(dirname(target), { recursive: true });
      atomicWriteUtf8(target, input.afterContent);
      return { outcome: 'written' };
    }
    // Older Hosts anchored both checkpoints to this file name and Markdown format.
    const path = join(repository.profileDir(userId), 'provenance', `${input.proposalId}-${input.sourceCatId}-capsule.md`);
    const content = [
      `# Provenance: profile-update ${input.proposalId}`, '',
      `- cat: ${input.sourceCatId}`, '- layer: capsule', '- target: capsule.md',
      `- thread: ${input.sourceThreadId}`, `- rationale: ${input.rationale}`,
      `- signalKind: ${input.signalProvenance.kind}`, `- signalSourceThread: ${input.signalProvenance.sourceThreadId}`,
      ...(input.signalProvenance.sourceMessageId ? [`- signalSourceMessage: ${input.signalProvenance.sourceMessageId}`] : []),
      '', '## Before (pinned at propose)', '', input.beforeContent, '', '## After', '', input.afterContent, '',
    ].join('\n');
    if (existsSync(path)) {
      const existing = readFileSync(path);
      const expected = Buffer.from(content);
      if (existing.equals(expected)) return { outcome: 'written' };
      // An old in-place writer may have stopped partway through this exact record.
      if (!input.recovering || !expected.subarray(0, existing.length).equals(existing)) return { outcome: 'source_conflict' };
    }
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteUtf8(path, content);
    return { outcome: 'written' };
  });
}
