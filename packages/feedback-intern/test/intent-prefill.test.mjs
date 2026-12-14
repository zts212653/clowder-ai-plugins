import test from 'node:test';
import assert from 'node:assert/strict';
import { createPanel } from '../ui/panel.js';
import { reportPreview } from '../.build/ui/report.js';
import { createDocument } from './dom.mjs';

const issueReport = {
  source: 'auto-diagnostic',
  issueId: 'fi_card',
  threadId: 'thread-1',
  title: '检测到异常 · API 配额超限',
  summary: 'API 配额已用尽，本次回复没有生成。',
  hint: '等额度重置，或切换账号。',
  detailsMarkdown: '**错误码**：`quota_exceeded`\n\n**最近对话**\n- 你：怎么没反应？',
};

function harness({ draft, intent = issueReport } = {}) {
  const document = createDocument();
  const calls = [];
  const bridgeCalls = [];
  const bridge = async (type, value) => {
    bridgeCalls.push({ type, value });
    if (type === 'intent') return intent;
    return true;
  };
  const call = async (input) => {
    calls.push(input.op);
    if (input.op === 'bootstrap')
      return {
        settings: { project: 'project', issueCreateUrl: 'https://example.test/issues/new' },
        draft,
        revision: draft ? 1 : undefined,
        items: [],
        clients: [],
      };
    if (input.op === 'new') return {};
    if (input.op === 'save')
      return { draft: { ...(draft ?? { id: 'new' }), report: input.report }, revision: 2, items: [] };
    return {};
  };
  const panel = createPanel({
    document,
    window: {},
    call,
    bridge,
    reportPreview,
    crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  return { panel, document, calls, bridgeCalls };
}

test('an issueReport prefill enters the empty original-description view once', async () => {
  const { panel, calls, bridgeCalls } = harness();
  await panel.boot();
  assert.ok(bridgeCalls.some((call) => call.type === 'intent' && call.value === 'issueReport'));
  assert.match(panel.state.report.title, /检测到异常 · API 配额超限/);
  assert.match(panel.state.report.body, /quota_exceeded/);
  assert.match(panel.state.report.body, /怎么没反应/);
  assert.match(panel.state.notice, /已从自动诊断带入本次异常上下文/);
  assert.ok(!calls.includes('save'), 'prefill must not save by itself');
  assert.ok(!calls.includes('prepare-analysis') && !calls.includes('analyze'), 'prefill never starts analysis');
});

test('an existing draft is preserved and a new draft can take the pending context', async () => {
  const { panel } = harness({
    draft: {
      id: 'draft-existing',
      version: 1,
      owner: 'user',
      createdAt: 1,
      updatedAt: 2,
      report: { kind: 'bug', title: 'bug: 我自己的问题', body: '已经写了一半的草稿。', attachments: [] },
    },
  });
  await panel.boot();
  assert.equal(panel.state.report.title, 'bug: 我自己的问题');
  assert.equal(panel.state.report.body, '已经写了一半的草稿。');
  assert.match(panel.state.notice, /已保留当前草稿/);
  assert.ok(panel.state.pendingDiagnostic);
  await panel.startNew();
  assert.match(panel.state.report.title, /检测到异常 · API 配额超限/);
  assert.match(panel.state.report.body, /quota_exceeded/);
});

test('no intent leaves the editor untouched', async () => {
  const { panel } = harness({ intent: null });
  await panel.boot();
  assert.equal(panel.state.report.title, '');
  assert.equal(panel.state.report.body, '');
  assert.equal(panel.state.notice, '');
});
