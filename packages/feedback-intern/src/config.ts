import { createHash } from 'node:crypto';
import type { Host } from './types.js';

export const defaultProject = 'innersource/clowder-ai_G/clowder-ai';
export const defaultIssueCreateUrl = 'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new';

export interface InternSettings {
  project: string;
  issueCreateUrl: string;
  origin: string;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效的请求对象');
  return value as Record<string, unknown>;
}

export function text(value: unknown, max = 100_000): string {
  if (typeof value !== 'string' || value.length > max) throw new Error('文本长度或格式无效');
  return value;
}

/** Configuration URLs are code-owned destinations: HTTPS only, no credentials,
 * query or fragment, so they can never carry report content. */
export function safeUrl(value: unknown): string {
  const url = new URL(text(value, 2048));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('地址必须是不含认证信息、查询参数和片段的 HTTPS 地址');
  }
  return url.href.replace(/\/$/, '');
}

export function parseSettings(projectValue: unknown, issueValue: unknown): InternSettings {
  const project = projectValue === undefined || projectValue === ''
    ? defaultProject : text(projectValue, 256).trim();
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(project) || project.length > 256) {
    throw new Error('CodeHub 项目必须使用 namespace/repository 格式');
  }
  const issueCreateUrl = issueValue === undefined || issueValue === ''
    ? defaultIssueCreateUrl : safeUrl(issueValue);
  const page = new URL(issueCreateUrl);
  if (!page.pathname.includes(`/${project}/`) || !/\/issues\/new$/.test(page.pathname)) {
    throw new Error('CodeHub 新建页地址必须与项目路径匹配，并以 /issues/new 结尾');
  }
  return { project, issueCreateUrl, origin: page.origin };
}

export async function readSettings(host: Host): Promise<InternSettings> {
  return parseSettings(await host.config.get('project'), await host.config.get('issueCreateUrl'));
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function feedbackTitle(kind: 'bug' | 'feat', title: string, body = ''): string {
  const summary = title.replace(/^(?:(?:bug|feat):\s*)+/i, '').trim()
    || body.trim().split('\n')[0] || '反馈';
  return `${kind}: ${summary.slice(0, 194)}`;
}

export const feedbackKey = (userId: string, id: string) => `feedback-intern-draft:${digest(userId)}:${id}`;
export const analysisKey = (userId: string, id?: string) => `feedback-intern-analysis:${digest(userId)}${id ? `:${id}` : ''}`;
export const indexKey = (userId: string) => `feedback-intern-index:${digest(userId)}`;
export const selectionKey = (userId: string) => `feedback-intern-selection:${digest(userId)}`;
