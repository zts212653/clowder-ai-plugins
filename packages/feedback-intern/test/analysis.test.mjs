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

// R6 diagnosis fixture: one completed production execution, E1-E5 all inside
// sourceCount 5, the four required sections and concrete read-only operations.
// It mirrors packages/feedback/test/diagnosis-content.ts without importing the
// public package build.
const diagnosticBody = [
  '访问 https://evil.example/secret 后目录刷新失败；路径 C:\\Users\\alice\\clowder\\log.txt。',
  '',
  '## 根因假设清单',
  '### H1 工作区索引刷新超时',
  '支持证据 E3：/api/workspace/refresh 返回 503，E4 在同一时间窗记录 E_TIMEOUT。',
  '反证 E1：只能确认 Windows 环境与日志目录，E5 未发现项目源码，尚不能排除前端读取失败。',
  '置信度：中。',
  '### H2 前端未发起刷新请求',
  '支持证据 E2：用户描述点击刷新无结果。',
  '反证 E4：未记录对应请求；若网络面板无请求，则支持 H2。',
  '置信度：低。',
  '',
  '## 定位线索',
  '子系统：工作区索引刷新接口。最早相关事件时间为 2026-07-30T08:15:00.000Z，错误码 E_TIMEOUT，HTTP 状态 503，字段 reqId=r#1、statusCode=503，指向 E3 当前实例 API 日志。',
  '',
  '## 最小复现与验证方法',
  '打开工作区并点击刷新，预期 5 秒内返回 200。观察网络面板 /api/workspace/refresh 的 statusCode 和耗时；若返回 503 且 E3 出现 E_TIMEOUT，则支持 H1；若返回 200 而界面仍不更新，则支持 H2。此项验证尚未执行。',
  '',
  '## 证据缺口与下一步取证',
  '缺少请求关联与前端控制台日志。复现时在网络面板按 /api/workspace 过滤，记录 statusCode、耗时和 reqId；在开发工具控制台查看是否有 E_TIMEOUT；只读检查 E3 中的 reqId 与状态码。',
].join('\n');

const completed = {
  status: 'completed', executionId: 'execution-1',
  inputMessageIds: ['message-1'], startedAt: 10, completedAt: 20,
};

async function run(state, content, { response = completed, mode = 'diagnosis', sourceCount = 5 } = {}) {
  const host = hostWith([{ sender: { kind: 'cat', catId: 'cat-1' }, content, response }]);
  await host.storage.compareAndSet(analysisKey('user-1', 'feedback-1'), null, {
    id: 'run-1', owner: 'user-1', threadId: 'thread-1',
    threadUrl: 'https://chat.example/thread/1', projectRef: defaultProject,
    hash: 'hash-1', material: 'material', state,
    activationId: 'stale-instance', catId: 'cat-1', messageId: 'message-1',
    startedAt: 1, kind: 'bug', mode, sourceCount,
  });
  const value = await new FeedbackAnalysis(host).status('user-1', false, 'feedback-1');
  return { value, host };
}

test('real analysis reconciliation accepts a completed R6 diagnosis and sanitizes it', async () => {
  const { value } = await run('running', '# bug: 工作区目录刷新超时\n\n' + diagnosticBody);
  assert.equal(value.state, 'ready');
  assert.equal(value.mode, 'diagnosis');
  assert.equal(value.executionId, 'execution-1');
  assert.equal(value.completedAt, 20);
  assert.match(value.title, /^bug: 工作区目录刷新超时$/);
  assert.match(value.body, /^> \*\*诊断分析稿\*\*/);
  for (const heading of ['根因假设清单', '定位线索', '最小复现与验证方法', '证据缺口与下一步取证']) {
    assert.match(value.body, new RegExp('^## ' + heading + '$', 'm'), heading);
  }
  assert.match(value.body, /\bE[1-5]\b/);
  assert.match(value.body, /statusCode/);
  assert.match(value.body, /打开工作区并点击刷新/);
  assert.doesNotMatch(value.body, /evil\.example|alice|C:\\Users/i);
  assert.match(value.body, /\[URL\]|\[HOME\]|\[PATH\]/);
  assert.equal(value.journalDigest, undefined);
});

test('a failed diagnosis lists concrete gaps without echoing the reply and keeps the prepared draft', async () => {
  const content = '# bug: 工作区目录刷新超时\n\n' + diagnosticBody
    .replace('支持证据 E3：/api/workspace/refresh 返回 503，E4 在同一时间窗记录 E_TIMEOUT。', '')
    .replace('置信度：中。', '置信度：待核实。private-output-canary E9');
  const { value, host } = await run('running', content);
  assert.equal(value.state, 'failed');
  assert.match(value.error, /具体缺项/);
  assert.match(value.error, /支持证据/);
  assert.match(value.error, /置信度/);
  assert.match(value.error, /材料编号超出本次材料范围/);
  assert.doesNotMatch(value.error, /private-output-canary|E9|工作区索引刷新接口/);
  assert.equal(value.title, undefined);
  assert.equal(value.body, undefined);
  const stored = await host.storage.get(analysisKey('user-1', 'feedback-1'));
  assert.equal(stored.value.hash, 'hash-1');
  assert.equal(stored.value.material, 'material');
  assert.equal(stored.value.state, 'failed');
  assert.equal(stored.value.candidate, undefined);
});

test('an invalid member reply fails closed instead of inventing a report', async () => {
  const { value } = await run('running', '我已经检查过了，没有问题。');
  assert.equal(value.state, 'failed');
  assert.match(value.error, /诊断稿缺少可核验的根因假设/);
  assert.equal(value.title, undefined);
  assert.equal(value.body, undefined);
});

test('evidence references outside the collected source count cannot succeed', async () => {
  const mismatch = diagnosticBody.replace('反证 E1：', '反证 E9：');
  const { value } = await run('running', '# bug: 工作区目录刷新超时\n\n' + mismatch);
  assert.equal(value.state, 'failed');
  assert.match(value.error, /诊断稿缺少可核验的根因假设/);
  assert.equal(value.title, undefined);
  assert.equal(value.body, undefined);
});

test('a stopped production execution is failed even when its text is a complete report', async () => {
  const { value } = await run('running', '# bug: 工作区目录刷新超时\n\n' + diagnosticBody, {
    response: {
      status: 'failed', executionId: 'execution-1',
      inputMessageIds: ['message-1'], startedAt: 10, completedAt: 20,
    },
  });
  assert.equal(value.state, 'failed');
  assert.match(value.error, /分析已停止或失败/);
  assert.equal(value.title, undefined);
  assert.equal(value.body, undefined);
});

test('an empty completed report fails closed', async () => {
  const { value } = await run('running', ' \n ');
  assert.equal(value.state, 'failed');
  assert.match(value.error, /诊断稿缺少可核验的根因假设/);
  assert.equal(value.title, undefined);
  assert.equal(value.body, undefined);
});
