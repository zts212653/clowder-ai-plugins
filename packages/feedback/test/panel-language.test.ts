import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import plugin from '../dist/index.js';
import { analysisKey, feedbackKey } from '../src/config.js';
import { fixture } from './service-fixture.js';

type Response = { status: number; headers: Record<string, string>; body: string | AsyncIterable<Uint8Array | string> };
const decode = async (body: Response['body']) =>
  JSON.parse(typeof body === 'string' ? body : Buffer.concat((await Array.fromAsync(body)).map(chunk => Buffer.from(chunk))).toString());
const language = (value?: string) => value === undefined ? {} : { headers: { 'accept-language': value } };
const uncached = (response: Response) => {
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(Object.keys(response.headers).some(name => name.toLowerCase() === 'vary'), false, 'the Host rejects a Vary response header');
};

test('the panel page is served in the Host language and never cached', async () => {
  const built = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const action = activation.actions['feedback.panel'];
  const page = (value?: string) => action({ request: { method: 'GET', path: 'panel', ...language(value) } }, undefined, { ...f.ctx, operation: 'read' }) as Promise<Response>;

  const english = await page('en');
  assert.equal(english.status, 200);
  assert.match(english.headers['content-type']!, /text\/html/);
  assert.match(english.body as string, /^<!doctype html><html lang="en">/i);
  assert.match(english.body as string, /<title>Feedback<\/title>/);
  assert.doesNotMatch(english.body as string, /<title>问题反馈<\/title>|lang="zh-CN"/);
  uncached(english);
  assert.match((await page('en-US')).body as string, /<html lang="en">/);

  for (const value of ['zh-CN', undefined, 'fr']) {
    const chinese = await page(value);
    assert.equal(chinese.body, built, `Accept-Language ${value} keeps today's page`);
    assert.match(chinese.body as string, /^<!doctype html><html lang="zh-CN">.*<title>问题反馈<\/title>/i);
    uncached(chinese);
  }

  const open = async (value?: string) => decode((await action({ request: { method: 'POST', path: 'feedback/panel', ...language(value), body: { op: 'open' } } }, undefined, f.ctx) as Response).body);
  assert.match((await open('en')).html, /<html lang="en">.*<title>Feedback<\/title>/);
  assert.equal((await open('zh-CN')).html, built);
});

test('panel errors follow Accept-Language while Chinese stays unchanged', async () => {
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const action = activation.actions['feedback.panel'];
  const call = async (input: unknown, value?: string) =>
    decode((await action({ request: { method: 'POST', path: 'feedback/panel', ...language(value), body: { input } } }, undefined, f.ctx) as Response).body);
  const save = { op: 'save', feedbackId: 'language-draft', targetId: 'clowder', report: { title: 'Draft', body: 'First', attachments: [] } };
  await call(save);

  assert.deepEqual(await call(save, 'en'), { error: 'The draft has changed. Save it as a new draft or reopen it.', code: 'revision_conflict' });
  for (const value of ['zh-CN', undefined]) {
    assert.deepEqual(await call(save, value), { error: '草稿版本已变化，请另存为新草稿或重新打开', code: 'revision_conflict' });
  }
  assert.deepEqual(await call({ op: 'delete-draft' }, 'en'), { error: 'Select a feedback record first.' });
  assert.deepEqual(await call({ op: 'delete-draft' }, 'zh-CN'), { error: '请先选择反馈记录' });

  const direct = await activation.actions['feedback.http']({ request: { method: 'POST', path: 'feedback', ...language('en'), body: { op: 'delete-draft' } } }, undefined, f.ctx) as Response;
  assert.equal(direct.status, 409);
  assert.deepEqual(direct.body, { error: 'Select a feedback record first.' });

  const foreign = { ...f.ctx, pluginInstanceId: 'other' };
  await assert.rejects(action({ request: { method: 'GET', path: 'panel', ...language('en') } }, undefined, foreign), /^Error: Open this panel from Feedback/);
  await assert.rejects(action({ request: { method: 'GET', path: 'panel', ...language('zh-CN') } }, undefined, foreign), /通过左栏反馈入口/);
});

test('a status stored by an earlier release reads in English and stays byte-identical in Chinese', async () => {
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const call = async (input: unknown, value?: string) => (await decode((await activation.actions['feedback.panel'](
    { request: { method: 'POST', path: 'feedback/panel', ...language(value), body: { input } } }, undefined, f.ctx) as Response).body)).result;
  const saved = await call({ op: 'save', targetId: 'clowder', report: { kind: 'bug', title: 'bug: Upload', body: 'Body', attachments: [] } });
  // 0.1.0-alpha.2 and 0.1.0-alpha.3 (src/service.ts `submit`) stored this when an attachment upload failed.
  const safeError = '附件上传未完成，Issue 尚未开始创建。已取得的回执已保留；不会自动重传。';
  const key = feedbackKey(f.ctx.userId, saved.journal.id);
  const stored = (await f.host.storage.get(key))!;
  const legacy = { ...stored.value as object, state: 'upload_failed', phase: 'uploading', uploads: [], safeError };
  assert.equal((await f.host.storage.compareAndSet(key, stored.revision, legacy)).applied, true);

  const english = await call({ op: 'bootstrap', feedbackId: saved.journal.id }, 'en');
  assert.equal(english.journal.state, 'upload_failed');
  assert.equal(english.journal.safeError,
    'The attachment upload didn’t finish, so the Issue wasn’t created. The receipts received so far are kept, and nothing is uploaded again automatically.');
  for (const value of ['zh-CN', undefined]) {
    assert.equal((await call({ op: 'bootstrap', feedbackId: saved.journal.id }, value)).journal.safeError, safeError);
  }
  assert.equal(((await f.host.storage.get(key))!.value as { safeError: string }).safeError, safeError, 'stored data is not rewritten');
});

test('the rail activity label follows Accept-Language', async () => {
  const f = fixture();
  const activation = await plugin.create().start(f.host);
  const saved = await f.service.dispatch({ op: 'save', targetId: 'clowder', report: { title: 'Draft', body: 'Body', attachments: [] } }, f.ctx) as { journal: { id: string } };
  await f.host.storage.compareAndSet(analysisKey(f.ctx.userId, saved.journal.id), null,
    { id: 'run', owner: f.ctx.userId, activationId: 'earlier', state: 'ready', viewed: false, threadId: 'thread', threadUrl: '', projectRef: '', hash: '', material: '' });
  const badge = async (value?: string) => decode((await activation.actions['feedback.panel'](
    { request: { method: 'GET', path: 'activity', ...language(value) } }, undefined, { ...f.ctx, operation: 'read' }) as Response).body);
  assert.deepEqual(await badge('en'), { badge: { kind: 'unread', label: 'An analysis is ready to view' } });
  assert.deepEqual(await badge(), { badge: { kind: 'unread', label: '有分析结果待查看' } });
});
