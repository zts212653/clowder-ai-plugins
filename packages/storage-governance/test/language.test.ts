import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import plugin from '../dist/index.js';
import { languageOf } from '../src/language.js';

// F124: the Host sends its shell language as `Accept-Language` (`en` or `zh-CN`) on every panel request.
const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;
const owner = (operation: 'read' | 'write', pluginInstanceId = 'fixture') => ({
  kind: 'owner-http-request' as const,
  userId: 'owner',
  pluginInstanceId,
  operation,
  assertCurrent: async () => {},
});
const headersFor = (language?: string) => (language === undefined ? {} : { 'accept-language': language });

test('reads English only from an en primary language tag', () => {
  for (const value of ['en', 'en-US', 'EN', 'En-gb', ' en ', 'en;q=0.9', 'en-US,zh-CN;q=0.5', ['en'], ['en-US', 'zh-CN']])
    assert.equal(languageOf({ 'accept-language': value }), 'en', JSON.stringify(value));
  for (const value of ['zh-CN', 'zh', 'zh-CN,en;q=0.9', '', '*', 'english', 'eng', 'fr-FR', 'e', '-en', 42, null,
    [], ['zh-CN', 'en'], [42]])
    assert.equal(languageOf({ 'accept-language': value }), 'zh', JSON.stringify(value));
  for (const headers of [undefined, null, {}, 'en', ['en'], { 'Accept-Language-Other': 'en' }])
    assert.equal(languageOf(headers), 'zh', JSON.stringify(headers));
});

test('serves the panel page in the Host shell language without varying the response', async () => {
  const built = await readFile(new URL('../dist/page.html', import.meta.url), 'utf8');
  const active = plugin.create().start({ pluginInstanceId: 'fixture' });
  const panel = (language?: string) => active.actions['storage-governance.panel'](
    { request: { method: 'GET', path: 'panel', headers: headersFor(language) } },
    undefined,
    owner('read'),
  );
  for (const language of [undefined, 'zh-CN', 'fr']) {
    const page = await panel(language);
    assert.equal(page.status, 200);
    assert.equal(page.body, built, `${language} keeps today's page`);
    assert.match(page.body, /<html lang="zh-CN">/u);
    assert.match(page.body, /<title>存储空间治理<\/title>/u);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.ok(!Object.keys(page.headers).some((name) => name.toLowerCase() === 'vary'));
  }
  const english = await panel('en');
  assert.equal(english.status, 200);
  assert.match(english.body, /^<!doctype html>\n<html lang="en">\n/u);
  assert.match(english.body, /<title>Storage governance<\/title>/u);
  assert.doesNotMatch(english.body, /<html lang="zh-CN">|<title>存储空间治理<\/title>/u);
  assert.equal(english.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(english.headers['cache-control'], 'no-store');
  assert.ok(!Object.keys(english.headers).some((name) => name.toLowerCase() === 'vary'));
});

async function uiStrings() {
  const window: Record<string, unknown> = {};
  const context = createContext({ window });
  for (const name of ['strings.zh.js', 'strings.en.js'])
    runInContext(await readFile(new URL(`../ui/${name}`, import.meta.url), 'utf8'), context);
  const tables = window.SGStrings as { zh: Record<string, unknown>; en: Record<string, unknown> };
  return tables;
}

test('the page carries the same keys in Chinese and English, and its English has no Chinese text', async () => {
  const { zh, en } = await uiStrings();
  assert.deepEqual(Object.keys(en), Object.keys(zh));
  for (const key of Object.keys(zh)) {
    assert.equal(typeof en[key], typeof zh[key], key);
    assert.ok(typeof zh[key] === 'string' || typeof zh[key] === 'function', key);
    assert.doesNotMatch(String(en[key]), CJK, key);
    if (typeof en[key] === 'function') {
      const sample = (en[key] as (...args: unknown[]) => unknown)('1', 1, '2', 2);
      assert.equal(typeof sample, 'string', key);
      assert.doesNotMatch(String(sample), CJK, key);
    }
  }
});

test('every string the page asks for exists, and the static Chinese markup matches its table', async () => {
  const { zh } = await uiStrings();
  const used = new Set<string>();
  for (const name of ['app.js', 'bridge.js', 'format.js', 'governance.js', 'model.js', 'render.js', 'retention.js']) {
    const source = await readFile(new URL(`../ui/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, CJK, `${name} keeps its copy in the string tables`);
    for (const [, key] of source.matchAll(/\bI\.t\('([^']+)'/gu)) used.add(key!);
    for (const [, prefix] of source.matchAll(/\bI\.label\('([^']+)'/gu))
      assert.ok(Object.keys(zh).some((key) => key.startsWith(prefix!)), `${name}: ${prefix}`);
  }
  assert.ok(used.size > 100);
  for (const key of used) assert.ok(Object.hasOwn(zh, key), key);

  // Static markup keeps today's Chinese; each translatable text or attribute names its key.
  const shell = await readFile(new URL('../ui/shell.html', import.meta.url), 'utf8');
  const body = shell.slice(shell.indexOf('<body>'), shell.indexOf('{{SCRIPTS}}'));
  let marked = 0;
  for (const [tag] of body.matchAll(/<[^>]+>/gu)) {
    for (const [, name, value] of tag.matchAll(/ ([a-z-]+)="([^"]*)"/gu)) {
      if (name!.startsWith('data-i18n') || !CJK.test(value!)) continue;
      const key = tag.match(new RegExp(` data-i18n-${name}="([^"]+)"`, 'u'))?.[1];
      assert.ok(key, `${tag} marks its ${name}`);
      assert.equal(zh[key], value, key);
      marked++;
    }
  }
  const text = body.replace(/<svg[\s\S]*?<\/svg>/gu, '').replace(/<[^>]*\bdata-i18n="([^"]+)"[^>]*>([^<]*)</gu,
    (_element, key: string, value: string) => {
      assert.equal(zh[key], value, key);
      marked++;
      return '<';
    });
  assert.doesNotMatch(text.replace(/<[^>]+>/gu, ''), CJK);
  // Every marker was checked: a marked element holds only its text.
  assert.equal(marked, body.match(/ data-i18n(?:-[a-z-]+)?="/gu)?.length);
  assert.ok(marked > 50);
});

async function transcriptPlugin(t: test.TestContext, dataPath?: string) {
  // The scan skips linked paths, and the macOS temporary directory is reached through one.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'storage-language-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcripts = join(root, 'transcripts');
  await mkdir(transcripts);
  await writeFile(join(transcripts, 'events.jsonl'), 'unattributed run');
  const entries = new Map<string, { revision: number; value: unknown }>();
  const host = {
    pluginInstanceId: 'fixture',
    ...(dataPath ? { dataPath: join(root, dataPath) } : {}),
    storage: {
      async get(key: string) {
        return entries.get(key);
      },
      async compareAndSet(key: string, expected: number | null, value: unknown) {
        if ((entries.get(key)?.revision ?? null) !== expected) return { applied: false };
        entries.set(key, { revision: (expected ?? 0) + 1, value });
        return { applied: true };
      },
    },
    conversationStorage: {
      async startRead() {
        return { threads: [], roots: [{ path: transcripts, category: 'transcript' }], files: [], nativeSessions: [], omissions: [] };
      },
    },
  };
  let active = plugin.create().start(host);
  t.after(() => active.stop());
  const call = async (method: 'GET' | 'POST', language: string | undefined, query?: object, body?: object) => {
    const response = await active.actions['storage-governance.scan'](
      { request: { method, path: 'scan', query, body, headers: headersFor(language) } },
      undefined,
      owner(method === 'GET' ? 'read' : 'write'),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.ok(!Object.keys(response.headers).some((name) => name.toLowerCase() === 'vary'));
    return JSON.parse(response.body);
  };
  await call('POST', 'en');
  let overview = await call('GET', 'en', { view: 'overview' });
  for (let attempt = 0; overview.job?.state === 'running' && attempt < 200; attempt++) {
    await delay(10);
    overview = await call('GET', 'en', { view: 'overview' });
  }
  assert.equal(overview.state, 'ready');
  const conversations = async (language: string | undefined, filters: Record<string, string> = {}) => {
    const page = await call('POST', language, undefined, { query: { view: 'conversations', ...filters } });
    assert.equal(page.view, 'conversations', JSON.stringify(page));
    return (page.conversations as { id: string; label: string }[]).map(({ id, label }) => ({ id, label }));
  };
  return {
    call,
    conversations,
    restart() {
      active.stop();
      active = plugin.create().start(host);
    },
  };
}

const unknownLevels = [
  { filters: {}, zh: '项目待确认', en: 'Project not identified' },
  { filters: { projectId: '__unknown__' }, zh: '会话待确认', en: 'Conversation not identified' },
  { filters: { projectId: '__unknown__', threadId: '__unknown__' }, zh: '成员待确认', en: 'Member not identified' },
  { filters: { projectId: '__unknown__', threadId: '__unknown__', catId: '__unknown__' }, zh: '运行段待确认', en: 'Session not identified' },
];

async function assertConversationLabels(conversations: Awaited<ReturnType<typeof transcriptPlugin>>['conversations']) {
  for (const level of unknownLevels) {
    assert.deepEqual(await conversations('en', level.filters), [{ id: '__unknown__', label: level.en }]);
    for (const language of ['zh-CN', undefined])
      assert.deepEqual(await conversations(language, level.filters), [{ id: '__unknown__', label: level.zh }]);
  }
  // Search matches the label the panel shows in that language.
  assert.equal((await conversations('en', { query: 'not identified' })).length, 1);
  assert.equal((await conversations('en', { query: '待确认' })).length, 0);
  assert.equal((await conversations('zh-CN', { query: '待确认' })).length, 1);
  assert.equal((await conversations('zh-CN', { query: 'not identified' })).length, 0);
}

test('labels conversations without an owner and the scan activity in the Host shell language', async (t) => {
  const storage = await transcriptPlugin(t);
  await assertConversationLabels(storage.conversations);
  assert.deepEqual(await storage.call('GET', 'en', { view: 'status' }), { activity: { kind: 'unread', label: 'Scan complete' } });
  for (const language of ['zh-CN', undefined])
    assert.deepEqual(await storage.call('GET', language, { view: 'status' }), { activity: { kind: 'unread', label: '扫描完成' } });
});

test('labels conversations read back from the saved detail index in the Host shell language', async (t) => {
  if (!process.getBuiltinModule?.('node:sqlite')) return t.skip('Host has no built-in SQLite');
  const storage = await transcriptPlugin(t, 'derived');
  storage.restart();
  const overview = await storage.call('GET', 'en', { view: 'overview' });
  assert.equal(overview.detailsAvailable, true);
  await assertConversationLabels(storage.conversations);
});
