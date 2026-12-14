import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { en, pickStrings, zh } from '../ui/i18n.js';
import { cjk, cjkLiterals } from './cjk-literals.js';

type Table = Record<string, unknown>;
const ui = new URL('../ui/', import.meta.url);

function entries(table: Table, prefix = ''): Array<[string, unknown]> {
  return Object.entries(table).flatMap(([key, value]) => value && typeof value === 'object'
    ? entries(value as Table, `${prefix}${key}.`) : [[`${prefix}${key}`, value] as [string, unknown]]);
}
/** A string, or what a string function renders for sample arguments. */
function rendered(value: unknown): string {
  if (typeof value === 'string') return value;
  assert.equal(typeof value, 'function');
  const render = value as (...args: unknown[]) => unknown;
  const output = render(...Array.from({ length: render.length }, (_, index) => index + 1));
  assert.equal(typeof output, 'string');
  return output as string;
}

test('the Chinese and English panel tables have the same keys and English has no CJK', () => {
  const chinese = entries(zh), english = entries(en);
  assert.deepEqual(english.map(([key]) => key).sort(), chinese.map(([key]) => key).sort());
  for (const [key, value] of english) {
    const text = rendered(value);
    assert.ok(text.trim(), key);
    assert.doesNotMatch(text, cjk, `${key}: ${text}`);
    assert.doesNotMatch(text, /'/u, `${key}: use the curly apostrophe ’`);
    assert.equal(typeof value, typeof Object.fromEntries(chinese)[key], key);
  }
  for (const [key, value] of chinese) assert.ok(rendered(value).trim(), key);
  const noon = new Date(2026, 11, 14, 12).getTime();
  assert.match(en.dateTime(noon), /^12\/14\/2026, 12:00:00\sPM$/u);
  assert.equal(zh.dateTime(noon), new Date(noon).toLocaleString('zh-CN'));
});

test('the page language picks the table: lang="en" reads English, anything else Chinese', () => {
  for (const lang of ['en', 'en-US', 'EN']) assert.equal(pickStrings(lang), en, lang);
  for (const lang of ['zh-CN', '', undefined, 'fr']) assert.equal(pickStrings(lang), zh, String(lang));
});

test('panel scripts keep user-visible text in the tables and only use keys that exist', async () => {
  // Matchers for text that is not shown as panel copy: a host font name, and headings inside the Chinese report body.
  const matchers = new Set(['/^["\']?(?:Microsoft YaHei|微软雅黑)["\']?$/i', '/^## 我的原话$/m', '/^## 已有分析$/m']);
  const scripts = (await readdir(ui)).filter(file => file.endsWith('.js') && file !== 'i18n-zh.js');
  const stray: string[] = [];
  const unknown: string[] = [];
  for (const file of scripts) {
    for (const { line, text, kind } of await cjkLiterals(new URL(file, ui))) {
      if (!(kind === 'regex' && matchers.has(text))) stray.push(`${file}:${line} ${text}`);
    }
    if (file.startsWith('i18n')) continue;
    const source = await readFile(new URL(file, ui), 'utf8');
    for (const [, key] of source.matchAll(/\bt\.(\w+)/gu)) if (!(key! in zh)) unknown.push(`${file}: t.${key}`);
  }
  assert.deepEqual(stray, []);
  assert.deepEqual(unknown, []);
});
