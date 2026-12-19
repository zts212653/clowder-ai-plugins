/**
 * Upstream rich blocks (`extra.rich.blocks`, the cat's `create_rich_block` output) → protocol
 * `blocks`. Version 1 passes cards through, and shows galleries and work cards as pictures where the
 * gateway can serve them (images.ts); every other kind becomes a one-line placeholder.
 *
 * Upstream cards have `title`, `bodyMarkdown`, `tone`, `fields` and `actions` (label + action id);
 * links to other conversations normally live in `bodyMarkdown` as `/thread/...` and `/group/...`
 * Markdown links, which the app parses itself. A structured `links` array is passed through when a
 * card carries one.
 */

import { galleryImages, workBlock } from './images.js';
import { extractProposalId, type ProposalResolutionLookup } from './proposals.js';
import type { CardLink, MessageBlock } from './protocol.js';

const PLACEHOLDER_TITLE: Readonly<Record<string, string>> = {
  diff: '代码改动',
  checklist: '清单',
  media_gallery: '图片',
  audio: '语音',
  interactive: '选择',
  html_widget: '小工具',
  file: '文件',
};

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function cardLinks(value: unknown): CardLink[] {
  if (!Array.isArray(value)) return [];
  const out: CardLink[] = [];
  for (const raw of value) {
    const l = raw as Record<string, unknown> | null;
    const label = text(l?.label);
    if (!l || !label) continue;
    const conversationId = text(l.conversationId) ?? text(l.threadId);
    const messageId = text(l.messageId);
    const groupId = text(l.groupId);
    if (!conversationId && !groupId) continue;
    out.push({
      label,
      ...(conversationId ? { conversationId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(groupId ? { groupId: groupId.startsWith('group:') ? groupId : `group:${groupId}` } : {}),
    });
  }
  return out;
}

export function mapBlock(raw: unknown, resolutions?: ProposalResolutionLookup): MessageBlock | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const kind = text(b.kind) ?? text(b.type);
  if (!kind) return null;
  if (kind === 'card') {
    const work = workBlock(b);
    if (work) return work;
    const fields = Array.isArray(b.fields)
      ? b.fields.flatMap((f) => {
          const field = f as { label?: unknown; value?: unknown } | null;
          return typeof field?.label === 'string' && typeof field.value === 'string' ? [{ label: field.label, value: field.value }] : [];
        })
      : [];
    const proposalId = resolutions ? extractProposalId(b) : null;
    const resolution = proposalId ? resolutions?.(proposalId) : undefined;
    const actions =
      resolution === undefined && Array.isArray(b.actions)
        ? b.actions.flatMap((a) => (text((a as { label?: unknown } | null)?.label) ? [{ label: (a as { label: string }).label }] : []))
        : [];
    const links = cardLinks(b.links);
    return {
      kind: 'card',
      title: typeof b.title === 'string' ? b.title : '',
      body: typeof b.bodyMarkdown === 'string' ? b.bodyMarkdown : typeof b.body === 'string' ? b.body : '',
      ...(text(b.tone) ? { tone: b.tone as string } : {}),
      ...(fields.length ? { fields } : {}),
      ...(links.length ? { links } : {}),
      ...(actions.length ? { actions } : {}),
      ...(resolution ? { resolution } : {}),
    };
  }
  if (kind === 'media_gallery') {
    const gallery = galleryImages(b);
    if (gallery) return gallery;
  }
  const title = text(b.title) ?? text(b.fileName) ?? text(b.filePath) ?? PLACEHOLDER_TITLE[kind] ?? '附件';
  return { kind: 'unsupported', title };
}

/** Blocks of one upstream message, in order. */
export function blocksOf(
  extra: Readonly<Record<string, unknown>> | undefined,
  resolutions?: ProposalResolutionLookup,
): MessageBlock[] {
  const rich = extra?.rich as { blocks?: unknown } | undefined;
  if (!rich || !Array.isArray(rich.blocks)) return [];
  return rich.blocks.map((block) => mapBlock(block, resolutions)).filter((b): b is MessageBlock => b !== null);
}
