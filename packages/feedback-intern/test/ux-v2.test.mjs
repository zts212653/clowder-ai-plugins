import test from 'node:test';
import assert from 'node:assert/strict';
import { createPanel } from '../ui/panel.js';
import { reportPreview } from '../.build/ui/report.js';
import { allText, click, createDocument, findButton } from './dom.mjs';

const issueCreateUrl = 'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new';
const threadUrl = 'http://127.0.0.1:4187/thread/run-1';
const digest = 'a'.repeat(64);
const draft = {
  version: 1, id: 'fb-1', owner: 'user', createdAt: 1, updatedAt: 2,
  report: { kind: 'bug', title: 'bug: 原始描述标题', body: '原始描述正文', attachments: [] },
};
const generatedReport = {
  title: 'bug: 分析报告标题', body: '# 报告正文\n\n- 结论一', basedOnDigest: digest, updatedAt: 10,
};
const readyAnalysis = {
  id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', threadUrl,
  title: generatedReport.title, body: generatedReport.body, journalDigest: digest, completedAt: 10,
};

function findTag(node, tag) {
  if (node.tagName === tag) return node;
  for (const child of node.children) {
    const found = findTag(child, tag);
    if (found) return found;
  }
  return null;
}
function findById(node, id) {
  if (node.id === id) return node;
  for (const child of node.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}
function findSeg(node, label) {
  if (node.tagName === 'BUTTON' && allText(node) === label) return node;
  for (const child of node.children) {
    const found = findSeg(child, label);
    if (found) return found;
  }
  return null;
}
function fireInput(node, value) {
  const listener = node.listeners.input?.[0];
  if (!listener) throw new Error(`no input listener on ${node.tagName}`);
  return listener({ target: { value } });
}
function banner(node) {
  if (node.className === 'flat-banner warn') return node;
  for (const child of node.children) {
    const found = banner(child);
    if (found) return found;
  }
  return null;
}

function harness(options = {}) {
  const document = createDocument();
  const calls = [];
  const bridges = [];
  const window = { open() { throw new Error('window.open must not be used'); }, confirm() { return true; } };
  const bridge = async (type, value) => {
    if (type === 'intent') return options.intent ?? null;
    bridges.push({ type, value });
    if (type === 'clipboard.text') return options.clipboardResult ?? true;
    return options[type] ?? true;
  };
  const call = async input => {
    calls.push({ op: input.op, ...input });
    if (input.op === 'bootstrap') {
      const id = input.feedbackId;
      const record = (options.records ?? []).find(item => item.id === id);
      return {
        settings: { project: 'innersource/clowder-ai_G/clowder-ai', issueCreateUrl },
        draft: record?.draft ?? options.draft ?? draft,
        revision: record?.revision ?? 1,
        items: options.items ?? [],
        clients: options.clients ?? [{ id: 'a', label: '成员甲', model: 'model-a' }, { id: 'b', label: '成员乙', model: 'model-b' }],
        analysis: record?.analysis ?? options.analysis,
        generatedReport: record?.generatedReport ?? options.generatedReport,
        reportStale: options.reportStale ?? false,
      };
    }
    if (input.op === 'save') {
      const base = options.draft ?? draft;
      return {
        draft: {
          ...base, report: input.report,
          ...(input.generatedReport ? { generatedReport: input.generatedReport } : {}),
        },
        revision: 2, items: [], selectionSaved: true,
        generatedReport: input.generatedReport, reportStale: options.reportStaleAfterSave ?? false,
      };
    }
    if (input.op === 'new') return {};
    if (input.op === 'history') return { items: options.items ?? [] };
    if (input.op === 'prepare-analysis') {
      return {
        material: 'MATERIAL-CANARY', hash: `hash-${input.clientId}`,
        analysis: {
          id: 'run', state: 'prepared', clientId: input.clientId, hash: `hash-${input.clientId}`,
          material: 'MATERIAL-CANARY', threadUrl,
        },
      };
    }
    if (input.op === 'analyze') {
      return { analysis: { id: 'run', state: 'running', clientId: input.clientId, hash: input.hash, threadUrl, progress: '正在分析' } };
    }
    if (input.op === 'analysis-status') return { analysis: options.status ?? { id: 'run', state: 'running' } };
    throw new Error(`unexpected call ${input.op}`);
  };
  const panel = createPanel({
    document, window, call, bridge, reportPreview, crypto,
    setTimeout: () => 0, clearTimeout: () => {},
  });
  return { panel, document, calls, bridges };
}

async function bootReport(options = {}) {
  const harnessed = harness({ draft, analysis: readyAnalysis, generatedReport, ...options });
  await harnessed.panel.boot();
  const app = harnessed.document.getElementById('app');
  return { ...harnessed, app };
}

test('a ready report opens straight into the report view, a draft into the description view, a run into progress', async () => {
  const ready = await bootReport();
  assert.equal(ready.panel.state.stage, 'report');
  assert.equal(ready.panel.state.view, 'report');
  assert.match(findSeg(ready.app, '分析报告').className, /active/);
  assert.equal(findSeg(ready.app, '原始描述').className.includes('active'), false);

  const draftOnly = harness({ draft, clients: [{ id: 'a', label: '成员甲', model: 'model-a' }] });
  await draftOnly.panel.boot();
  const inputApp = draftOnly.document.getElementById('app');
  assert.equal(draftOnly.panel.state.stage, 'input');
  assert.ok(findButton(inputApp, '生成分析报告'), 'a draft still offers generation');
  assert.equal(findSeg(inputApp, '分析报告'), null, 'a draft has no report tab');

  const running = harness({ draft, analysis: { ...readyAnalysis, state: 'running', title: undefined, body: undefined } });
  await running.panel.boot();
  const progressApp = running.document.getElementById('app');
  assert.equal(running.panel.state.stage, 'analysis');
  assert.equal(running.panel.state.view, 'progress');
  assert.ok(findSeg(progressApp, '分析进度'));
  assert.ok(findSeg(progressApp, '原始描述（只读）'));
});

test('a record with a report never offers the generation action again', async () => {
  const { app } = await bootReport();
  assert.equal(findButton(app, '生成分析报告'), null);
  assert.equal(findButton(app, '重新分析').className, 'secondary');
  assert.equal(findButton(app, '基于新描述重新分析'), null);
});

test('the original description and the generated report stay independent', async () => {
  const { panel, app, calls } = await bootReport();
  assert.equal(panel.state.report.title, draft.report.title);
  assert.equal(panel.state.report.body, draft.report.body);
  assert.equal(panel.state.generatedReport.title, generatedReport.title);
  assert.equal(panel.state.generatedReport.body, generatedReport.body);

  await click(findSeg(app, '原始描述'));
  assert.equal(panel.state.stage, 'input');
  fireInput(findById(app, 'feedback-title'), 'bug: 改过的原始标题');
  const prepare = findButton(app, '基于新描述重新分析');
  await click(prepare);
  const save = calls.find(entry => entry.op === 'save');
  const prepared = calls.find(entry => entry.op === 'prepare-analysis');
  assert.ok(save, 'editing the description saves it before re-analysing');
  assert.equal(save.report.title, 'bug: 改过的原始标题');
  assert.equal(save.generatedReport.title, generatedReport.title, 'the old report is not overwritten either');
  assert.ok(prepared, 'the explicit re-analysis re-prepares the sanitized material');
  assert.equal(calls.some(entry => entry.op === 'analyze'), false, 'preparing never sends by itself');
  assert.match(panel.state.notice, /当前旧报告仍保留/);
});

test('editing the original description flags the report stale and drives the stale actions', async () => {
  const { panel, app } = await bootReport();
  await click(findSeg(app, '原始描述'));
  assert.equal(findButton(app, '查看分析报告').className, 'primary');
  fireInput(findById(app, 'feedback-body'), '原始描述正文（已修改）');
  const staleBanner = banner(app);
  assert.ok(staleBanner, 'the stale notice is rendered');
  assert.equal(staleBanner.hidden, false);
  assert.match(allText(staleBanner), /原始描述已修改，当前报告基于旧版生成/);
  assert.equal(findButton(app, '基于新描述重新分析').className, 'primary');
  assert.equal(findButton(app, '查看原报告').className, 'secondary');

  await click(findButton(app, '查看原报告'));
  assert.equal(panel.state.stage, 'report');
  assert.equal(panel.state.report.body, '原始描述正文（已修改）', 'the original edit is kept');
  assert.equal(panel.state.generatedReport.body, generatedReport.body, 'the old report is kept too');
});

test('the report view shows the stale banner and switches its primary action to re-analyse', async () => {
  const { panel, app } = await bootReport();
  panel.state.reportStale = true;
  panel.render();
  const reportApp = panel.state.stage === 'report' ? app : app;
  assert.match(allText(banner(reportApp)), /原始描述已修改，当前报告基于旧版生成/);
  assert.equal(findButton(reportApp, '基于新描述重新分析').className, 'primary');
  assert.equal(findButton(reportApp, '查看原报告').className, 'secondary');
  assert.equal(findButton(reportApp, '打开 CodeHub 新建页'), null, 'a stale report is not handed off as current');
});

test('copy title and copy body sit next to their content and confirm inline', async () => {
  const { panel, app, bridges } = await bootReport();
  const titleButton = findButton(app, '复制标题');
  await click(titleButton);
  assert.deepEqual(bridges, [{ type: 'clipboard.text', value: generatedReport.title }]);
  assert.equal(titleButton.textContent, '✓ 已复制');
  assert.ok(titleButton.className.includes('copied'));

  await click(findButton(app, '编辑'));
  const bodyInput = findById(app, 'report-body');
  fireInput(bodyInput, '# 微调后的报告正文');
  const bodyButton = findButton(app, '复制正文');
  await click(bodyButton);
  assert.deepEqual(bridges.at(-1), { type: 'clipboard.text', value: '# 微调后的报告正文' });
  assert.equal(bodyButton.textContent, '✓ 已复制');
  assert.equal(findButton(app, '复制报告'), null);
  assert.equal(findButton(app, '复制完整报告'), null);
  // Editing the generated body marks the draft dirty for the close-time save.
  assert.equal(panel.state.dirty, true);
});

test('a draft offers save, skip-analysis preview and generation, and skip preview persists a separate report', async () => {
  const harnessed = harness({ draft, clients: [{ id: 'a', label: '成员甲', model: 'model-a' }] });
  await harnessed.panel.boot();
  const app = harnessed.document.getElementById('app');
  assert.ok(findButton(app, '保存草稿'));
  assert.equal(findButton(app, '跳过分析直接预览').className, 'secondary');
  assert.equal(findButton(app, '生成分析报告').className, 'primary');

  await click(findButton(app, '跳过分析直接预览'));
  assert.equal(harnessed.panel.state.stage, 'report');
  assert.equal(harnessed.panel.state.view, 'report');
  const save = harnessed.calls.find(entry => entry.op === 'save');
  assert.ok(save, 'the preview report is persisted');
  assert.equal(save.report.body, draft.report.body, 'the original description is sent unchanged');
  assert.equal(save.generatedReport.body, draft.report.body);
  assert.ok(save.generatedReport.basedOnDigest === undefined, 'the server derives the basis digest');
  assert.equal(harnessed.calls.some(entry => entry.op === 'analyze'), false);
});

test('a legacy stored draft without a generated report still opens deterministically', async () => {
  const adopted = {
    version: 1, id: 'fb-legacy', owner: 'user', createdAt: 1, updatedAt: 2,
    report: { kind: 'bug', title: 'bug: 旧版采用后的标题', body: '旧版报告正文', attachments: [] },
  };
  const legacyAnalysis = {
    id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', threadUrl,
    title: adopted.report.title, body: adopted.report.body, journalDigest: 'b'.repeat(64), completedAt: 5,
  };
  const harnessed = harness({ draft: adopted, analysis: legacyAnalysis, generatedReport: undefined });
  await harnessed.panel.boot();
  const app = harnessed.document.getElementById('app');
  assert.equal(harnessed.panel.state.stage, 'report');
  assert.equal(harnessed.panel.state.generatedReport.title, adopted.report.title);
  assert.equal(harnessed.panel.state.reportStale, false);
  assert.equal(findSeg(app, '原始描述（已修改）'), null, 'an adopted legacy shape is not flagged stale');
  assert.equal(findButton(app, '生成分析报告'), null);

  const original = { ...adopted, id: 'fb-legacy-2', report: { ...adopted.report, title: 'bug: 原始描述', body: '原始正文' } };
  const originalAnalysis = {
    id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', threadUrl,
    title: 'bug: 分析标题', body: '分析正文', journalDigest: digest, completedAt: 6,
  };
  const second = harness({ draft: original, analysis: originalAnalysis });
  await second.panel.boot();
  assert.equal(second.panel.state.stage, 'report');
  assert.equal(second.panel.state.report.body, '原始正文', 'the legacy original description is preserved');
  assert.equal(second.panel.state.generatedReport.body, '分析正文');
  assert.equal(second.panel.state.reportStale, false);
});

test('the history list routes each row to its deterministic view', async () => {
  const records = [
    {
      id: 'r-ready', revision: 2, analysis: readyAnalysis, generatedReport,
      draft: { ...draft, id: 'r-ready', generatedReport },
    },
    {
      id: 'r-draft', revision: 1, analysis: undefined, generatedReport: undefined,
      draft: { ...draft, id: 'r-draft', report: { kind: 'feat', title: 'feat: 纯草稿', body: '草稿正文', attachments: [] } },
    },
  ];
  const harnessed = harness({
    records,
    items: [
      { id: 'r-ready', title: generatedReport.title, status: 'ready', revision: 2 },
      { id: 'r-draft', title: 'feat: 纯草稿', status: 'draft', revision: 1 },
    ],
  });
  await harnessed.panel.boot();
  await harnessed.panel.refreshHistory();
  const app = harnessed.document.getElementById('app');
  assert.equal(harnessed.panel.state.stage, 'history');
  const rows = [];
  const collect = node => {
    if (node.tagName === 'ARTICLE' && node.className === 'history-item') rows.push(node);
    node.children.forEach(collect);
  };
  collect(app);
  assert.equal(rows.length, 2);
  await click(rows[0]);
  assert.equal(harnessed.panel.state.feedbackId, 'r-ready');
  assert.equal(harnessed.panel.state.stage, 'report');
});
