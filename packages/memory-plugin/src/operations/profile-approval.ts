import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CAPSULE_APPROVAL_OPERATION,
  PRIMER_APPROVAL_OPERATION,
  type ProfileApprovalResult,
  profileApprovalSchema,
} from '@clowder-ai/plugin-memory-contract/profile';
import type { openMemoryStorage } from '../open-memory-storage.js';
import type { FileProfileRepository } from '../profile/FileProfileRepository.js';
import { atomicWriteUtf8 } from '../profile/atomic-profile-write.js';
import {
  PROFILE_CAPSULE_RELATIVE_PATH,
  PROFILE_CORPUS_RELATIVE_PATH,
  relationshipPrimerRelativePath,
  renderUserCapsuleSection,
} from '../profile/profile-contract.js';
import { profileRevisionOf } from '../profile/profile-revision.js';

export async function dispatchProfileApproval(
  repository: FileProfileRepository,
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'runWrite'>,
  source: { caller(): Promise<{ userId: string; viewer: { type: 'cat' | 'user' } }>; assertCurrent(): Promise<void> },
  value: unknown,
): Promise<ProfileApprovalResult> {
  const request = profileApprovalSchema.parse(value);
  const { input, operation } = request;
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user') throw new Error('profile_owner_scope_required');
  if (profileRevisionOf(input.beforeContent) !== input.expectedRevision) return { outcome: 'stale_revision' };
  const capsule = operation === CAPSULE_APPROVAL_OPERATION;
  if (capsule) {
    try {
      if (!renderUserCapsuleSection(input.afterContent)) return { outcome: 'invalid_content' };
    } catch {
      return { outcome: 'invalid_content' };
    }
  }
  const relationshipKey = request.operation === PRIMER_APPROVAL_OPERATION ? request.input.relationshipKey : undefined;
  const layer = relationshipKey !== undefined ? 'primer' : capsule ? 'capsule' : 'corpus';
  return storage.runWrite(async () => {
    await source.assertCurrent();
    if (input.step === 'content') {
      const target = relationshipKey !== undefined
        ? repository.primerPathForRelationship(userId, relationshipKey)
        : capsule ? repository.capsuleWritePath(userId) : repository.corpusPath(userId);
      const current = capsule
        ? (repository.readCapsule(userId)?.content ?? '')
        : existsSync(target) ? readFileSync(target, 'utf8') : '';
      if (profileRevisionOf(current) !== input.expectedRevision) {
        return { outcome: input.recovering && current === input.afterContent ? 'written' : 'stale_revision' };
      }
      mkdirSync(dirname(target), { recursive: true });
      atomicWriteUtf8(target, input.afterContent);
      return { outcome: 'written' };
    }
    // Older Hosts anchored both checkpoints to this file name and Markdown format.
    const targetPath = relationshipKey !== undefined
      ? relationshipPrimerRelativePath(relationshipKey)
      : capsule ? PROFILE_CAPSULE_RELATIVE_PATH : PROFILE_CORPUS_RELATIVE_PATH;
    const path = join(repository.profileDir(userId), 'provenance', `${input.proposalId}-${input.sourceCatId}-${layer}.md`);
    const content = [
      `# Provenance: profile-update ${input.proposalId}`, '',
      `- cat: ${input.sourceCatId}`, `- layer: ${layer}`, `- target: ${targetPath}`,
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
