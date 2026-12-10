import type { PluginMessagingDraft } from '@clowder-ai/plugin-sdk';
import { relationshipKeyFromPrimerRelativePath } from './profile-contract.js';
import { computeProfileLineDiff } from './profile-line-diff.js';
import type { OwnedProfileProposal } from './profile-proposal-import.js';
import { profileRevisionOf } from './profile-revision.js';

export function summarizeProfileProposalDiff(proposal: OwnedProfileProposal) {
  const diff = computeProfileLineDiff(proposal.beforeContent, proposal.afterContent);
  return {
    beforeRevision: proposal.baseContentHash
      ? `sha256:${proposal.baseContentHash}`
      : profileRevisionOf(proposal.beforeContent),
    afterRevision: profileRevisionOf(proposal.afterContent),
    identical: diff.identical,
    initialWrite: diff.initialWrite,
    addedLineCount: diff.addedLineCount,
    removedLineCount: diff.removedLineCount,
    hunkCount: diff.hunks.length,
    unifiedDiff: diff.unifiedDiff,
  };
}

function markdownFence(char: '\x60' | '~', pattern: RegExp, content: string) {
  const longest = [...content.matchAll(pattern)].reduce((max, [run]) => Math.max(max, run.length), 2);
  return char.repeat(longest + 1);
}

export function profileApprovalDraft(
  proposal: OwnedProfileProposal,
  diff: ReturnType<typeof summarizeProfileProposalDiff>,
  ownerName: string,
): PluginMessagingDraft & { threadId: string } {
  const { proposalId, targetLayer, targetPath, rationale, sourceCatId, sourceThreadId, afterContent, signalProvenance } =
    proposal;
  const id = `profile-update-${proposalId}`;
  const title =
    targetLayer === 'capsule'
      ? '提议更新开场简介'
      : targetLayer === 'corpus'
        ? '提议更新共享事实档案（corpus）'
        : `提议更新 ${sourceCatId} 的关系档案（primer）`;
  const content = targetLayer === 'primer'
    ? `提议更新 ${relationshipKeyFromPrimerRelativePath(targetPath)} persona 的关系档案（primer）`
    : title;
  const labels: Record<OwnedProfileProposal['signalProvenance']['kind'], string> = {
    'cvo-instructed': `cvo-instructed（${ownerName}指示）`,
    'cat-declared': 'cat-declared（猫主动声明）',
    'magic-word': 'magic-word（Magic Word 触发）',
    'message-coordinate': 'message-coordinate（消息坐标锚定）',
    'sign-off': `sign-off（${ownerName}签字/驳回）`,
    reaction: `reaction（${ownerName}反馈/表情）`,
  };
  const before = proposal.beforeContent || '（空 — 首次写入）';
  const fence = markdownFence('\x60', /\x60+/g, [before, afterContent].join('\n'));
  const diffBody = diff.unifiedDiff || '（内容无逐行差异）';
  const tilde = markdownFence('~', /~+/g, diffBody);
  return {
    threadId: sourceThreadId,
    idempotencyKey: `approval:F231:${proposalId}`,
    payload: {
      provenance: { epistemicStatus: 'inference' },
      elements: [
        { kind: 'text', elementId: `title-${id}`, payload: { text: content } },
        {
          kind: 'rich_block',
          elementId: id,
          payload: {
            id,
            kind: 'card',
            v: 1,
            tone: 'info',
            title,
            bodyMarkdown: [
              rationale, '', `**改动（+${diff.addedLineCount} / -${diff.removedLineCount} 行）：**`,
              `${tilde}diff`, diffBody, tilde, '', '**当前内容：**', fence, before, fence,
              '', '**提议改为：**', fence, afterContent, fence,
            ].join('\n'),
            fields: [
              { label: '目标', value: targetPath },
              { label: '来源', value: labels[signalProvenance.kind] },
            ],
            actions: [
              { label: '批准并写入', action: 'profile-update:approve', payload: { proposalId } },
              { label: '驳回', action: 'profile-update:reject', payload: { proposalId } },
            ],
            meta: { approval: { producerId: 'F231', canonicalProposalId: proposalId } },
          },
        },
      ],
    },
  };
}
