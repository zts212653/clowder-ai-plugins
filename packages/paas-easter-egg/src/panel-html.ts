import { escapeHtml, vision } from './credential-html.js';
import { scenarioBatch } from './scenarios.js';

export function panelHtml(template: string, threadId = '') {
  return template.replace('__THREAD__', () => escapeHtml(threadId))
    .replace('__VISION__', () => escapeHtml(vision))
    .replace('__SCENARIOS__', () => escapeHtml(JSON.stringify(scenarioBatch())));
}
