import test from 'node:test';
import assert from 'node:assert/strict';
import { FeedbackAnalysis } from '../dist/analysis.js';
import { analysisKey, defaultProject } from '../dist/config.js';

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

function hostWith(replies) {
  return {
    pluginInstanceId: 'plugin-1',
    dataPath: 'tmp',
    storage: new MemoryStorage(),
    config: { get: async () => undefined },
    secrets: { get: async () => undefined },
    threads: { readMessages: async () => replies },
  };
}

async function run(status, content, response = { status: 'completed', inputMessageIds: ['message-1'] }) {
  const host = hostWith([{ sender: { kind: 'cat', catId: 'cat-1' }, content, response }]);
  await host.storage.compareAndSet(analysisKey('user-1', 'feedback-1'), null, {
    id: 'run-1', owner: 'user-1', threadId: 'thread-1',
    threadUrl: 'https://chat.example/thread/1', projectRef: defaultProject,
    hash: 'hash-1', material: 'material', state: status,
    activationId: 'stale-instance', catId: 'cat-1', messageId: 'message-1',
    startedAt: 1, kind: 'bug',
  });
  const value = await new FeedbackAnalysis(host).status('user-1', false, 'feedback-1');
  return { value, host };
}

test('real analysis reconciliation turns a completed CodeHub report into a sanitized candidate', async () => {
  const { value } = await run('running', [
    '# bug: 启动失败',
    '',
    '访问 https://evil.example/secret 后失败。',
    '路径 C:\\Users\\alice\\clowder\\log.txt。',
  ].join('\n'));
  assert.equal(value.state, 'ready');
  assert.match(value.title, /^bug: 启动失败$/);
  assert.match(value.body, /启动失败|失败/);
  assert.doesNotMatch(value.body, /evil\.example|alice|C:\\Users/i);
  assert.match(value.body, /\[URL\]|\[HOME\]|\[PATH\]/);
  assert.equal(value.journalDigest, undefined);
});

test('an invalid member reply fails closed instead of inventing a report', async () => {
  const { value } = await run('running', '我已经检查过了，没有问题。');
  assert.equal(value.state, 'failed');
  assert.match(value.error, /不是有效报告/);
  assert.equal(value.title, undefined);
  assert.equal(value.body, undefined);
});

test('a stopped reply is reported as failed without a candidate', async () => {
  const { value } = await run('running', '', { status: 'failed', inputMessageIds: ['message-1'] });
  assert.equal(value.state, 'failed');
  assert.match(value.error, /分析已停止或失败/);
});
