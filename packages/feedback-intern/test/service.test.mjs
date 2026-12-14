import test from 'node:test';
import assert from 'node:assert/strict';
import { InternService } from '../dist/service.js';
import { analysisKey, digest, feedbackKey } from '../dist/config.js';

class MemoryStorage {
  #rows = new Map();
  async get(key) {
    const row = this.#rows.get(key);
    return row ? { revision: row.revision, value: row.value } : undefined;
  }
  async compareAndSet(key, expected, value) {
    const row = this.#rows.get(key);
    if ((row?.revision ?? null) !== expected) return { applied: false };
    const revision = (row?.revision ?? 0) + 1;
    this.#rows.set(key, { revision, value });
    return { applied: true, revision };
  }
}

function fixture() {
  const storage = new MemoryStorage();
  const host = {
    pluginInstanceId: 'plugin-1',
    dataPath: 'tmp',
    storage,
    config: { get: async () => undefined },
    secrets: { get: async () => undefined },
    members: { list: async () => [], get: async () => ({ available: true }) },
  };
  const context = {
    kind: 'owner-http-request', operation: 'write', userId: 'user-1',
    pluginInstanceId: 'plugin-1', requestIdentity: { requestId: 'request-1' },
    signal: new AbortController().signal, assertCurrent: async () => {},
  };
  return { service: new InternService(host), context, storage };
}

test('saving a draft sanitizes content and never stores attachments', async () => {
  const { service, context } = fixture();
  const result = await service.dispatch({
    op: 'save',
    report: {
      kind: 'feat', title: '需要 token: abc',
      body: '访问 https://evil.example/secret?q=1\nC:\\Users\\alice\\work\\x.log\n联系 alice@example.com',
      attachments: [],
    },
  }, context);
  const report = result.draft.report;
  assert.equal(report.kind, 'feat');
  assert.match(report.title, /^feat: /);
  assert.doesNotMatch(report.title, /abc/);
  assert.match(report.title, /\[REDACTED\]/);
  assert.doesNotMatch(report.body, /evil\.example|alice|C:\\Users/i);
  assert.deepEqual(report.attachments, []);
  assert.equal(result.draft.owner, 'user-1');

  await assert.rejects(() => service.dispatch({
    op: 'save',
    report: {
      kind: 'bug', title: 'bug: 截图', body: '正文',
      attachments: [{ id: 'a', name: 'x.png', mime: 'image/png', sha256: 'x', base64: 'x' }],
    },
  }, context), /不保存截图/);
});

test('prepare and analyze forward the same journalDigest for the stored draft', async () => {
  const { service, context } = fixture();
  const forwarded = [];
  service.analysis.dispatch = async data => {
    forwarded.push(data);
    return { analysis: { state: data.op === 'analyze' ? 'running' : 'prepared' } };
  };
  const saved = await service.dispatch({
    op: 'save', report: { kind: 'bug', title: 'bug: 边界', body: '正文' },
  }, context);
  await service.dispatch({
    op: 'prepare-analysis', feedbackId: saved.draft.id, revision: saved.revision, clientId: 'cat-1',
  }, context);
  await service.dispatch({
    op: 'analyze', feedbackId: saved.draft.id, clientId: 'cat-1', hash: 'hash-1', confirmed: true,
  }, context);
  assert.deepEqual(forwarded.map(data => data.op), ['prepare-analysis', 'analyze']);
  assert.match(forwarded[0].journalDigest, /^[0-9a-f]{64}$/);
  assert.equal(forwarded[1].journalDigest, forwarded[0].journalDigest);
});

test('the panel service exposes no create, submit, upload or publish operation', async () => {
  const { service, context } = fixture();
  const saved = await service.dispatch({ op: 'save', report: { kind: 'bug', title: 'bug: x', body: 'y' } }, context);
  for (const op of ['submit', 'publish', 'create-issue', 'upload', 'open-github']) {
    await assert.rejects(
      () => service.dispatch({ op, feedbackId: saved.draft.id, revision: saved.revision }, context),
      /不支持的反馈操作/, op,
    );
  }
});

test('a generated report is sanitized and stored beside the untouched original description', async () => {
  const { service, context } = fixture();
  const result = await service.dispatch({
    op: 'save',
    report: { kind: 'bug', title: 'bug: 原始标题', body: '原始正文 https://evil.example/x' },
    generatedReport: { title: 'bug: 生成标题 token: abc', body: '生成正文 https://evil.example/y' },
  }, context);
  assert.equal(result.draft.report.body, '原始正文 [URL]', 'the original description keeps its own sanitization');
  assert.match(result.draft.generatedReport.title, /\[REDACTED\]/);
  assert.match(result.draft.generatedReport.body, /\[URL\]/);
  assert.equal(result.draft.generatedReport.basedOnDigest, digest(result.draft.report));
  assert.equal(result.reportStale, false);
  assert.deepEqual(result.draft.report.attachments, []);

  const boot = await service.dispatch({ op: 'bootstrap', feedbackId: result.draft.id }, context);
  assert.equal(boot.draft.report.body, '原始正文 [URL]');
  assert.equal(boot.generatedReport.body, '生成正文 [URL]');
  assert.equal(boot.reportStale, false);
  const history = await service.dispatch({ op: 'history' }, context);
  assert.equal(history.items[0].title, 'bug: 生成标题 token: [REDACTED]', 'the list shows the report title');
});

test('changing the original description after the report was generated marks it stale', async () => {
  const { service, context } = fixture();
  const first = await service.dispatch({
    op: 'save',
    report: { kind: 'bug', title: 'bug: 原始一', body: '正文一' },
    generatedReport: { title: '生成标题', body: '生成正文' },
  }, context);
  const basedOnDigest = first.draft.generatedReport.basedOnDigest;
  const second = await service.dispatch({
    op: 'save', feedbackId: first.draft.id, revision: first.revision,
    report: { kind: 'bug', title: 'bug: 原始二', body: '正文二' },
    generatedReport: { title: '生成标题', body: '生成正文', basedOnDigest },
  }, context);
  assert.equal(second.reportStale, true);
  assert.equal(second.draft.report.body, '正文二');
  assert.equal(second.draft.generatedReport.body, '生成正文', 'the old report is preserved');
  const boot = await service.dispatch({ op: 'bootstrap', feedbackId: first.draft.id }, context);
  assert.equal(boot.reportStale, true);
  assert.equal(boot.draft.report.body, '正文二');
  assert.equal(boot.generatedReport.body, '生成正文');
});

test('an invalid report basis digest is rejected instead of guessed', async () => {
  const { service, context } = fixture();
  await assert.rejects(() => service.dispatch({
    op: 'save',
    report: { kind: 'bug', title: 'bug: x', body: 'y' },
    generatedReport: { title: 't', body: 'b', basedOnDigest: 'not-a-digest' },
  }, context), /来源摘要无效/);
});

test('prepare and analyze still digest the original description when a report exists', async () => {
  const { service, context } = fixture();
  const forwarded = [];
  service.analysis.dispatch = async data => {
    forwarded.push(data);
    return { analysis: { state: data.op === 'analyze' ? 'running' : 'prepared' } };
  };
  const saved = await service.dispatch({
    op: 'save',
    report: { kind: 'bug', title: 'bug: 原始标题', body: '原始正文' },
    generatedReport: { title: '生成标题', body: '生成正文' },
  }, context);
  await service.dispatch({
    op: 'prepare-analysis', feedbackId: saved.draft.id, revision: saved.revision, clientId: 'cat-1',
  }, context);
  await service.dispatch({
    op: 'analyze', feedbackId: saved.draft.id, clientId: 'cat-1', hash: 'hash-1', confirmed: true,
  }, context);
  assert.equal(forwarded[0].journalDigest, digest(saved.draft.report));
  assert.equal(forwarded[1].journalDigest, forwarded[0].journalDigest);
});

test('a legacy draft stored without a generated report still opens on its report', async () => {
  const { service, context, storage } = fixture();
  const analysisTitle = 'bug: 旧版分析标题';
  const analysisBody = '旧版分析正文';
  const adopted = {
    version: 1, id: 'fb-legacy', owner: 'user-1', createdAt: 1, updatedAt: 2,
    report: { kind: 'bug', title: analysisTitle, body: analysisBody, attachments: [] },
  };
  await storage.compareAndSet(feedbackKey('user-1', 'fb-legacy'), null, adopted);
  await storage.compareAndSet(analysisKey('user-1', 'fb-legacy'), null, {
    id: 'run', owner: 'user-1', state: 'ready', activationId: 'activation',
    catId: 'cat-1', candidate: { title: analysisTitle, body: analysisBody },
    journalDigest: digest(adopted.report), threadUrl: 'http://127.0.0.1:4187/thread/run-1',
    hash: 'h', material: '', threadId: 't',
  });
  const boot = await service.dispatch({ op: 'bootstrap', feedbackId: 'fb-legacy' }, context);
  assert.equal(boot.draft.report.body, analysisBody, 'the legacy record is returned as stored');
  assert.equal(boot.generatedReport.title, analysisTitle);
  assert.equal(boot.reportStale, false, 'an adopted legacy shape is not falsely stale');

  const original = {
    version: 1, id: 'fb-legacy-2', owner: 'user-1', createdAt: 1, updatedAt: 2,
    report: { kind: 'bug', title: 'bug: 原始保留', body: '原始保留正文', attachments: [] },
  };
  await storage.compareAndSet(feedbackKey('user-1', 'fb-legacy-2'), null, original);
  await storage.compareAndSet(analysisKey('user-1', 'fb-legacy-2'), null, {
    id: 'run', owner: 'user-1', state: 'ready', activationId: 'activation',
    catId: 'cat-1', candidate: { title: 'bug: 分析标题', body: '分析正文' },
    journalDigest: digest(original.report), threadUrl: 'http://127.0.0.1:4187/thread/run-2',
    hash: 'h', material: '', threadId: 't2',
  });
  const second = await service.dispatch({ op: 'bootstrap', feedbackId: 'fb-legacy-2' }, context);
  assert.equal(second.draft.report.body, '原始保留正文', 'the original description survives');
  assert.equal(second.generatedReport.body, '分析正文');
  assert.equal(second.reportStale, false);
});
