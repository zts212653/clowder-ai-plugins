/**
 * The Host's shell language (F124). The Host sends `Accept-Language: en` in its English UI and `zh-CN` in its
 * Chinese UI on every panel request: the page fetch and each request the page makes over the bridge.
 * A missing or unknown value keeps the plugin's original Chinese.
 */
export type Language = 'zh' | 'en';

export function languageOf(headers: unknown): Language {
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) return 'zh';
  const header = (headers as Record<string, unknown>)['accept-language'];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return 'zh';
  const primary = value.split(',')[0]!.split(';')[0]!.trim().split('-')[0]!.toLowerCase();
  return primary === 'en' ? 'en' : 'zh';
}

const copy = {
  zh: {
    title: '存储空间治理',
    // Project, conversation, member and session levels of the conversation summary.
    unassigned: ['项目待确认', '会话待确认', '成员待确认', '运行段待确认'],
    scanning: '正在扫描',
    scanned: '扫描完成',
  },
  en: {
    title: 'Storage governance',
    unassigned: ['Project not identified', 'Conversation not identified', 'Member not identified', 'Session not identified'],
    scanning: 'Scanning',
    scanned: 'Scan complete',
  },
} as const satisfies Record<Language, { title: string; unassigned: readonly string[]; scanning: string; scanned: string }>;

/** The built page is Chinese. Its script reads `<html lang>` to choose its strings, dates and numbers. */
export function pageIn(language: Language, html: string) {
  if (language === 'zh') return html;
  return html
    .replace('<html lang="zh-CN">', '<html lang="en">')
    .replace(`<title>${copy.zh.title}</title>`, `<title>${copy[language].title}</title>`);
}

/** The label of a conversation summary row whose owner at that level is unknown (depth 0 is the project). */
export function unassignedLabel(language: Language, depth: number) {
  return copy[language].unassigned[Math.min(depth, copy[language].unassigned.length - 1)]!;
}

export function activityLabel(language: Language, kind: 'busy' | 'unread') {
  return kind === 'busy' ? copy[language].scanning : copy[language].scanned;
}
