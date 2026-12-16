import { english, englishPatterns } from './messages-en.js';
import { legacyEnglish } from './messages-legacy-en.js';

/** Panel language. The Host sends `Accept-Language: en` in its English UI and `zh-CN` in its Chinese UI. */
export type Language = 'zh' | 'en';

/** English when the first language range is `en` or `en-*`; Chinese (the original panel) otherwise. */
export function panelLanguage(header: unknown): Language {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return 'zh';
  const primary = value.split(',', 1)[0]!.split(';', 1)[0]!.trim();
  return /^en(?:-|$)/iu.test(primary) ? 'en' : 'zh';
}

/** Reads the language of a webhook action input `{ request: { headers } }`; never throws on a malformed input. */
export function requestLanguage(input: unknown): Language {
  const request = field(input, 'request');
  return panelLanguage(field(field(request, 'headers'), 'accept-language'));
}

/**
 * Messages are written in Chinese at their source; the panel boundary translates them for the English UI. Stored
 * records can still hold text an earlier release wrote, so the legacy entries are consulted too.
 */
export function localize(message: string, language: Language): string {
  if (language === 'zh') return message;
  const exact = english.get(message) ?? legacyEnglish.get(message)?.english;
  if (exact !== undefined) return exact;
  for (const [pattern, render] of englishPatterns) {
    const match = pattern.exec(message);
    if (match) return render(...match.slice(1));
  }
  return message;
}

export function localizeError(error: unknown, language: Language): unknown {
  if (!(error instanceof Error)) return error;
  const message = localize(error.message, language);
  return message === error.message ? error : new Error(message, { cause: error });
}

/**
 * Backend status text inside a panel result: notices, stored submission errors, analysis state and the untitled
 * conversation label. Report titles, bodies and analysis material are content for the Issue and stay as written.
 */
export function localizeResult(value: unknown, language: Language): unknown {
  if (language === 'zh' || !isRecord(value)) return value;
  const result: Record<string, unknown> = { ...value };
  if (typeof result.message === 'string') result.message = localize(result.message, language);
  if (isRecord(result.journal)) result.journal = translated(result.journal, ['safeError'], language);
  if (isRecord(result.analysis)) result.analysis = translated(result.analysis, ['error', 'progress'], language);
  for (const list of ['items', 'feedback']) {
    const items = result[list];
    if (Array.isArray(items)) result[list] = items.map(item => isRecord(item) ? translated(item, ['linkedThreadLabel'], language) : item);
  }
  return result;
}

/**
 * scripts/build-ui.mjs writes the Chinese page. The English page differs only in its document language and title;
 * the UI script reads `<html lang>` to choose its strings. test/panel-language.test.ts pins both heads.
 */
export function panelPage(html: string, language: Language): string {
  const head = '<!doctype html><html lang="zh-CN">';
  if (language === 'zh' || !html.startsWith(head)) return html;
  return `<!doctype html><html lang="en">${html.slice(head.length).replace('<title>问题反馈</title>', '<title>Feedback</title>')}`;
}

function translated(value: Record<string, unknown>, keys: string[], language: Language) {
  const result = { ...value };
  for (const key of keys) if (typeof result[key] === 'string') result[key] = localize(result[key], language);
  return result;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}
