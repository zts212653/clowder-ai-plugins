import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPanel } from '../ui/panel.js';
import { reportPreview } from '../.build/ui/report.js';
import { allText, click, createDocument, findButton } from './dom.mjs';

const issueCreateUrl = 'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new';
const threadUrl = 'http://127.0.0.1:4187/thread/run-1';
const draft = {
  version: 1, id: 'fb-1', owner: 'user', createdAt: 1, updatedAt: 2,
  report: { kind: 'bug', title: 'bug: 无法启动', body: '# bug: 无法启动\n\n复现步骤', attachments: [] },
};
const readyAnalysis = {
  id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', threadUrl,
  title: 'bug: 无法启动', body: '# bug: 无法启动\n\n分析报告正文', journalDigest: 'a'.repeat(64), completedAt: 10,
};

function findByLabel(node, label) {
  if (node.tagName === 'BUTTON' && node.getAttribute('aria-label') === label) return node;
  for (const child of node.children) {
    const found = findByLabel(child, label);
    if (found) return found;
  }
  return null;
}

function harness(options = {}) {
  const { openUrlFails = false, slowSave = false, clipboardFails = false, analysis } = options;
  const openUrlResult = 'openUrlResult' in options ? options.openUrlResult : true;
  const clipboardResult = 'clipboardResult' in options ? options.clipboardResult : true;
  const document = createDocument();
  const calls = [];
  const events = [];
  const intentCalls = [];
  let releaseSave;
  const saveGate = slowSave ? new Promise(resolve => { releaseSave = resolve; }) : undefined;
  const window = {
    opened: 0,
    open() { this.opened += 1; throw new Error('window.open must not be used in the iframe'); },
    confirm() { return true; },
  };
  const bridge = async (type, value) => {
    if (type === 'intent') {
      intentCalls.push(value);
      return options.intent ?? null;
    }
    calls.push({ type, value });
    events.push({ kind: 'bridge', type });
    if (type === 'openUrl' && openUrlFails) throw new Error('宿主拒绝打开链接');
    if (type === 'openThread') return options.openThreadResult ?? true;
    if (type === 'clipboard.text') {
      if (clipboardFails) throw new Error('宿主剪贴板不可用');
      return clipboardResult;
    }
    return type === 'openUrl' ? openUrlResult : undefined;
  };
  const call = async input => {
    events.push({ kind: 'call', op: input.op });
    if (input.op === 'save') {
      if (saveGate) await saveGate;
      return {
        draft: {
          ...draft, report: input.report,
          ...(input.generatedReport ? { generatedReport: input.generatedReport } : {}),
        },
        revision: 2, items: [], selectionSaved: true,
        generatedReport: input.generatedReport, reportStale: false,
      };
    }
    assert.equal(input.op, 'bootstrap');
    return {
      settings: { project: 'innersource/clowder-ai_G/clowder-ai', issueCreateUrl },
      draft: 'draft' in options ? options.draft : draft,
      revision: 1, items: options.items ?? [],
      clients: options.clients ?? [{ id: 'a', label: '成员甲', model: 'model-a' }],
      analysis: analysis ?? options.analysis,
      generatedReport: options.generatedReport,
      reportStale: options.reportStale ?? false,
    };
  };
  const panel = createPanel({
    document, window, call, bridge, reportPreview, crypto,
    setTimeout: () => 0, clearTimeout: () => {},
  });
  return { panel, document, window, calls, events, intentCalls, releaseSave: () => releaseSave?.() };
}

/** A report record opens on the deterministic report view. */
async function bootReport(options = {}) {
  const harnessed = harness({ analysis: readyAnalysis, ...options });
  await harnessed.panel.boot();
  return harnessed;
}

test('a record with a report renders the report view with a decluttered handoff footer', async () => {
  const { panel, document } = await bootReport();
  assert.equal(panel.state.stage, 'report');
  assert.equal(panel.state.view, 'report');
  assert.equal(panel.state.report.body, draft.report.body, 'the original description is untouched');
  assert.equal(panel.state.generatedReport.body, readyAnalysis.body);
  const app = document.getElementById('app');
  const text = allText(app);
  assert.match(text, /CodeHub 问题反馈/);
  assert.match(text, /已保存 · 仅正文不含截图/);
  assert.equal(findButton(app, '打开 CodeHub 新建页').className, 'primary');
  assert.equal(findButton(app, '打开 CodeHub 新建页').dataset.publish, 'manual');
  assert.equal(findButton(app, '重新分析').className, 'secondary');
  assert.equal(findByLabel(app, '复制新建页链接').getAttribute('title'), '复制 CodeHub 新建页链接');
  assert.equal(findButton(app, '复制标题').className, 'copy-pill');
  assert.equal(findButton(app, '复制正文').className, 'copy-pill');
  // The user's ruling: contextual copies only, never a whole-report copy, and
  // an existing report never offers the generation action again.
  assert.equal(findButton(app, '复制报告'), null);
  assert.equal(findButton(app, '复制完整报告'), null);
  assert.equal(findButton(app, '生成分析报告'), null);
});

test('clicking the primary action only asks the host to open the configured URL', async () => {
  const { panel, document, window, calls, events } = await bootReport();
  await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
  assert.equal(window.opened, 0, 'must not call window.open first');
  assert.deepEqual(calls, [{ type: 'openUrl', value: issueCreateUrl }]);
  assert.deepEqual(events.filter(event => event.kind === 'bridge'), [{ kind: 'bridge', type: 'openUrl' }]);
  assert.match(panel.state.notice, /手动填写、提交/);
});

test('a missing or non-true openUrl receipt fails explicitly without a success notice', async () => {
  for (const openUrlResult of [undefined, false, {}, 'ok', 1]) {
    const { panel, document } = await bootReport({ openUrlResult });
    await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
    assert.equal(panel.state.notice, '', String(openUrlResult));
    assert.match(panel.state.error, /未确认打开 CodeHub 新建页/, String(openUrlResult));
  }
});

test('a rejected openUrl receipt stays handled while a slow draft save is pending', async () => {
  const { panel, document, releaseSave } = await bootReport({ openUrlFails: true, slowSave: true });
  panel.state.dirty = true;
  panel.render();
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const pending = click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unhandled, 0, 'the openUrl rejection must be observed immediately');
    releaseSave();
    await pending;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.match(panel.state.error, /宿主拒绝打开链接/);
  assert.doesNotMatch(panel.state.notice, /已请求/);
});

test('openUrl is sent before the draft save so the click stays user-activated', async () => {
  const { panel, document, events } = await bootReport();
  panel.state.dirty = true;
  panel.render();
  await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
  assert.deepEqual(events.slice(1, 3), [
    { kind: 'bridge', type: 'openUrl' },
    { kind: 'call', op: 'save' },
  ]);
  assert.equal(panel.state.dirty, false);
});

test('a failed open does not auto-copy and leaves the clipboard untouched', async () => {
  const { panel, document, calls } = await bootReport({ openUrlFails: true });
  await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
  assert.deepEqual(calls, [{ type: 'openUrl', value: issueCreateUrl }]);
  assert.equal(calls.some(entry => entry.type.startsWith('clipboard.')), false);
  assert.match(panel.state.error, /宿主拒绝打开链接/);
});

test('the report footer opens the analysis session with the pure thread id only', async () => {
  const { panel, document, calls, window } = await bootReport();
  await click(findButton(document.getElementById('app'), '查看分析会话'));
  assert.deepEqual(calls, [{ type: 'openThread', value: 'run-1' }]);
  assert.equal(calls.some(entry => entry.type === 'openUrl'), false);
  assert.equal(window.opened, 0);
  assert.match(panel.state.notice, /已请求宿主打开分析会话/);
});

test('the compact create-link icon copies the configured URL with a strict receipt', async () => {
  const { panel, document, calls } = await bootReport();
  const icon = findByLabel(document.getElementById('app'), '复制新建页链接');
  await click(icon);
  assert.deepEqual(calls, [{ type: 'clipboard.text', value: issueCreateUrl }]);
  assert.equal(icon.textContent, '✓ 已复制');
  assert.ok(icon.className.includes('copied'));
  assert.equal(calls.some(entry => entry.type === 'openUrl'), false, 'copying must not open anything');
});

test('only a true clipboard receipt reports the create link as copied', async () => {
  for (const clipboardResult of [false, undefined, {}, 'true', 1]) {
    const { panel, document, calls } = await bootReport({ clipboardResult });
    const icon = findByLabel(document.getElementById('app'), '复制新建页链接');
    await click(icon);
    assert.equal(icon.textContent, '⧉', String(clipboardResult));
    assert.match(panel.state.error, /复制失败/, String(clipboardResult));
    assert.equal(calls.some(entry => entry.type === 'openUrl'), false);
  }
});

test('a rejected clipboard write fails without opening anything', async () => {
  const { panel, document, window } = await bootReport({ clipboardFails: true });
  await click(findButton(document.getElementById('app'), '复制正文'));
  assert.match(panel.state.error, /复制失败/);
  assert.equal(window.opened, 0);
});

test('boot does not write the clipboard or submit anything', async () => {
  const { panel, calls } = harness();
  await panel.boot();
  assert.deepEqual(calls, []);
  assert.equal(panel.state.stage, 'input');
});

test('the built panel artifact keeps the manual handoff and drops the whole-report copy', async () => {
  const html = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');
  assert.match(html, /<main id="app"><\/main>/);
  assert.match(html, /CodeHub 问题反馈/);
  // esbuild escapes non-ASCII JS strings; these are 打开 / 手动.
  assert.match(html, /\\u6253\\u5F00/);
  assert.match(html, /\\u624B\\u52A8/);
  assert.match(html, /openUrl/);
  assert.match(html, /openThread/);
  assert.doesNotMatch(html, /window\.open/);
  assert.doesNotMatch(html, /github|please report this to/i);
  assert.match(html, /Copyright \(c\) 2018\+, MarkedJS/);

  const manifest = await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8');
  assert.match(manifest, /pluginId:\s*official\.feedback-intern/);
  assert.doesNotMatch(manifest, /github|token|login|upload/i);

  const pdl = await readFile(new URL('../console/pdl.yaml', import.meta.url), 'utf8');
  assert.match(pdl, /bridge:\s*\n\s*openUrl:\s*true\s*\n\s*openThread:\s*true/);
  assert.match(pdl, /type:\s*frame/);
});
