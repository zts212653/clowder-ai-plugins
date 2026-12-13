import { escapeHtml, vision } from './credential-html.js';

export function panelHtml(template: string, threadId = '', voucherId = '', intent = '') {
  return template.replace('__THREAD__', () => escapeHtml(threadId))
    .replace('__VISION__', () => escapeHtml(vision))
    .replace('__VOUCHER__', () => escapeHtml(voucherId))
    .replace('__INTENT__', () => escapeHtml(intent));
}
