import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { zh } from '../ui/i18n-zh.js';

const issueReport = {
  source: 'auto-diagnostic',
  issueId: 'fi_card',
  threadId: 'thread-1',
  title: '检测到异常 · API 配额超限',
  summary: 'API 配额已用尽，本次回复没有生成。',
  hint: '等额度重置，或切换账号。',
  detailsMarkdown: '**错误码**：`quota_exceeded`\n\n**最近对话**\n- 你：怎么没反应？',
};

function node() {
  return {
    dataset: {},
    append() {},
    replaceChildren() {},
    addEventListener() {},
    querySelector() {
      return undefined;
    },
    querySelectorAll() {
      return [];
    },
    scrollTop: 0,
  };
}

async function boot({ journal, intent = issueReport, claimCalls = [] } = {}) {
  const calls = [];
  const bridgeCalls = [];
  const nodeValue = node();
  const context = createContext({
    t: zh,
    Blob,
    atob,
    document: { getElementById: () => nodeValue, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    el: node,
    reportPreview: node,
    reportReader: node,
    feedbackForm: () => [],
    feedbackHistory: node,
    crypto: { randomUUID: () => 'feedback-intent' },
    bridge: async (type, value) => {
      bridgeCalls.push({ type, value });
      if (type === 'intent') return intent;
      return true;
    },
    claimIntent: async (name) => {
      claimCalls.push(name);
      return intent;
    },
    beforeClose: async () => {},
    copyImage: async () => {},
    normalizePicture: async () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    console,
    call: async (input) => {
      calls.push(input.op);
      if (input.op === 'bootstrap')
        return {
          targets: [{ id: 'target' }],
          clients: [],
          items: [],
          journal,
          revision: journal ? 1 : undefined,
          analysis: undefined,
        };
      if (input.op === 'save')
        return {
          journal: {
            id: 'feedback-intent',
            state: 'draft',
            target: { id: 'target' },
            report: input.report,
          },
          revision: 2,
          selectionSaved: true,
        };
      if (input.op === 'history') return { items: [] };
      return {};
    },
  });
  const source = await readFile(new URL('../ui/main.js', import.meta.url), 'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm, ''), context);
  // Let the boot run settle through bootstrap -> openRecord -> claimIntent.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return { state: runInContext('state', context), actions: runInContext('({startNew,applyDiagnosticPrefill})', context), calls, bridgeCalls };
}

test('an issueReport prefill enters the empty editor once and is never auto-submitted', async () => {
  const claimCalls = [];
  const { state, calls, bridgeCalls } = await boot({ claimCalls });
  assert.deepEqual(claimCalls, ['issueReport']);
  assert.deepEqual(bridgeCalls, []); // claimIntent is the only intent read; bridge is for HTTP/UI only
  assert.match(state.report.title, /检测到异常 · API 配额超限/);
  assert.match(state.report.body, /quota_exceeded/);
  assert.match(state.report.body, /怎么没反应/);
  assert.match(state.feedbackNotice, /已从自动诊断带入本次异常上下文/);
  assert.equal(state.dirty, true);
  assert.ok(!calls.includes('save'), 'prefill must not save a draft by itself');
  assert.ok(!calls.includes('prepare-analysis') && !calls.includes('analyze'), 'prefill never starts analysis');
});

test('an existing unsaved draft is preserved, and a new draft can take the pending context', async () => {
  const claimCalls = [];
  const { state, actions } = await boot({
    claimCalls,
    journal: {
      id: 'draft-existing',
      state: 'draft',
      target: { id: 'target' },
      report: { kind: 'bug', title: 'bug: 我自己的问题', body: '这是我已经写了一半的草稿。', attachments: [] },
    },
  });
  assert.equal(state.report.title, 'bug: 我自己的问题');
  assert.equal(state.report.body, '这是我已经写了一半的草稿。');
  assert.match(state.feedbackNotice, /已保留当前草稿/);
  assert.ok(state.pendingDiagnostic);
  await actions.startNew();
  assert.match(state.report.title, /检测到异常 · API 配额超限/);
  assert.match(state.report.body, /quota_exceeded/);
});

test('no intent leaves the editor untouched', async () => {
  const { state, bridgeCalls } = await boot({ intent: null });
  assert.deepEqual(bridgeCalls, []);
  assert.equal(state.report.title, '');
  assert.equal(state.report.body, '');
  assert.equal(state.feedbackNotice, '');
});
