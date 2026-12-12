import { escapeHtml, vision } from './credential-html.js';

export function panelHtml(template: string, threadId = '') {
  return template.replace('__THREAD__', () => escapeHtml(threadId))
    .replace('__VISION__', () => escapeHtml(vision));
}
