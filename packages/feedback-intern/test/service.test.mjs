import test from 'node:test';
import assert from 'node:assert/strict';
import { InternService } from '../dist/service.js';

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
  };
  const context = {
    kind: 'owner-http-request', operation: 'write', userId: 'user-1',
    pluginInstanceId: 'plugin-1', requestIdentity: { requestId: 'request-1' },
    signal: new AbortController().signal, assertCurrent: async () => {},
  };
  return { service: new InternService(host), context };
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
