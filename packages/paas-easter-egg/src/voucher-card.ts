import { displayNumber, validRecipient } from './credential-html.js';
import type { Host, Voucher } from './types.js';

export const cardKind = 'paas_voucher';
export const credentialPluginId = 'official.paas-easter-egg';
export const deliveryFailureNotice = '凭证已签发，但凭证卡投递失败，可重试。';

export type DeliveryState = 'sent' | 'already-sent' | 'failed';

/** The same fixed route the workbench already reads; only the origin prefix is supplied by the Host. */
export function credentialPath(id: string, threadId: string) {
  return '/api/plugins/' + credentialPluginId + '/credential/' + encodeURIComponent(id) +
    '?threadId=' + encodeURIComponent(threadId);
}

export function deliveryKey(id: string) {
  return 'paas-easter-egg:issued:v1:' + id;
}

/**
 * host.origin is only an origin. It is never treated as a caller-supplied URL: the path is always
 * this plugin's fixed credential route, and credentials, paths, queries and fragments are rejected.
 */
export function localOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function issuedTime(time: number) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(time);
}

export interface IssuedCardView {
  threadId: string;
  voucherId: string;
  number: string;
  title: string;
  bodyMarkdown: string;
  fields: { label: string; value: string }[];
  copyLink: string;
  relativeLink: string;
  downloadName: string;
}

/**
 * Public presentation only. No blessing, cat id, fingerprint, storage key or filesystem path is copied
 * from the credential body; the card can be safely delivered to the original thread.
 */
export function issuedCardView(voucher: Voucher, threadId: string, origin?: string): IssuedCardView {
  const number = displayNumber(voucher);
  const relativeLink = credentialPath(voucher.id, threadId);
  const named = Boolean(validRecipient(voucher.recipientHandle));
  const fields = [
    { label: '凭证编号', value: number },
    { label: '联签席位', value: voucher.seats.length + ' 位成员' },
    { label: '签发时间', value: issuedTime(voucher.issuedAt ?? voucher.createdAt) },
    ...(voucher.edition === 'gold' ? [{ label: '版本', value: '✦ 鎏金限定' }] : []),
  ];
  return {
    threadId,
    voucherId: voucher.id,
    number,
    title: 'PaaS 彩蛋凭证已签发',
    bodyMarkdown: '凭证 **' + number + '** 已完成真实联签。\n\n' +
      (named
        ? '点击 [HTML 凭证](' + relativeLink + ') 可在右侧「页面预览」查看完整凭证页，也可在右侧「PaaS 彩蛋」工作台下载。'
        : '尚未填写署名：点击 [HTML 凭证](' + relativeLink + ') 可在右侧「页面预览」查看未署名预览版；' +
          '填写名字后即可在右侧「PaaS 彩蛋」工作台下载正式 HTML 凭证。'),
    fields,
    copyLink: origin ? origin + relativeLink : '',
    relativeLink,
    downloadName: number + '.html',
  };
}

export function issuedCardBlock(voucher: Voucher, threadId: string) {
  const view = issuedCardView(voucher, threadId);
  return {
    id: 'paas-voucher-card-' + voucher.id,
    kind: 'card',
    v: 1,
    title: view.title,
    bodyMarkdown: view.bodyMarkdown,
    tone: 'success',
    fields: view.fields,
    // meta is a locator only. The card webhook always re-reads the owner's current thread KV.
    meta: { kind: cardKind, voucherId: voucher.id },
  };
}

export function issuedCardText(voucher: Voucher) {
  return 'PaaS 彩蛋凭证已签发 · ' + displayNumber(voucher) + '。' +
    (validRecipient(voucher.recipientHandle)
      ? '点击「HTML 凭证」可在右侧页面预览查看，或到右侧「PaaS 彩蛋」工作台下载。'
      : '尚未填写署名：点击「HTML 凭证」可查看未署名预览版，填写名字后即可下载正式凭证。');
}

/**
 * Durable, idempotent delivery of the issued card. Never called before the CAS recorded issuedAt.
 * A failed attempt is reported as a failure; a later sign retry looks the stable key up first.
 * The caller is re-checked immediately before the host send, so an expired caller cannot deliver.
 */
export async function deliverIssuedCard(
  host: Host, voucher: Voucher, threadId: string, assertCurrent?: () => Promise<void>,
): Promise<DeliveryState> {
  const idempotencyKey = deliveryKey(voucher.id);
  try {
    const original = await host.messaging.findSent?.({ threadId, idempotencyKey });
    if (original) return 'already-sent';
  } catch {
    // The lookup is an optimization. A send under the same stable key is still idempotent in the Host.
  }
  if (!host.messaging.send) return 'failed';
  await assertCurrent?.();
  try {
    await host.messaging.send({
      threadId,
      idempotencyKey,
      // No wake: the card is a record in the current thread, not a new turn.
      payload: {
        provenance: { epistemicStatus: 'inference' },
        elements: [
          { elementId: 'paas-voucher-text-' + voucher.id, kind: 'text', payload: { text: issuedCardText(voucher) } },
          {
            elementId: 'paas-voucher-card-' + voucher.id,
            kind: 'rich_block',
            payload: issuedCardBlock(voucher, threadId),
          },
        ],
      },
    });
    return 'sent';
  } catch {
    return 'failed';
  }
}
