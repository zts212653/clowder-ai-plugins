import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPanel } from '../ui/panel.js';
import { reportPreview } from '../.build/ui/report.js';
import { allText, click, createDocument, findButton } from './dom.mjs';

const issueCreateUrl = 'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new';
const draft = {
  version: 1, id: 'fb-1', owner: 'user', createdAt: 1, updatedAt: 2,
  report: { kind: 'bug', title: 'bug: 无法启动', body: '# bug: 无法启动\n\n复现步骤', attachments: [] },
};

function harness(options = {}) {
  const { openUrlFails = false, slowSave = false, clipboardFails = false, analysis } = options;
  const openUrlResult = 'openUrlResult' in options ? options.openUrlResult : true;
  const clipboardResult = options.clipboardResult;
  const document = createDocument();
  const calls = [];
  const events = [];
  let releaseSave;
  const saveGate = slowSave ? new Promise(resolve => { releaseSave = resolve; }) : undefined;
  const window = {
    opened: 0,
    open() { this.opened += 1; throw new Error('window.open must not be used in the iframe'); },
    confirm() { return true; },
  };
  const bridge = async (type, value) => {
    calls.push({ type, value });
    events.push({ kind: 'bridge', type });
    if (type === 'openUrl' && openUrlFails) throw new Error('宿主拒绝打开链接');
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
      return { draft: { ...draft, report: input.report }, revision: 2, items: [], selectionSaved: true };
    }
    assert.equal(input.op, 'bootstrap');
    return {
      settings: { project: 'innersource/clowder-ai_G/clowder-ai', issueCreateUrl },
      draft, revision: 1, items: [], clients: [], analysis,
    };
  };
  const panel = createPanel({
    document, window, call, bridge, reportPreview, crypto,
    setTimeout: () => 0, clearTimeout: () => {},
  });
  return { panel, document, window, calls, events, releaseSave: () => releaseSave?.() };
}

test('generated panel renders a draft and a primary manual handoff action', async () => {
  const { panel, document } = harness();
  await panel.boot();
  panel.state.stage = 'review';
  panel.render();
  const app = document.getElementById('app');
  const text = allText(app);
  assert.match(text, /CodeHub 问题反馈/);
  assert.match(text, /请自行粘贴并检查/);
  const main = findButton(app, '打开 CodeHub 新建页');
  assert.ok(main, 'manual handoff button is rendered');
  assert.equal(main.className, 'primary');
  assert.equal(main.dataset.publish, 'manual');
  assert.equal(findButton(app, '复制报告').className, 'text');
  assert.equal(findButton(app, '复制新建页链接').className, 'secondary');
});

test('clicking the primary action only asks the host to open the configured URL', async () => {
  const { panel, document, window, calls } = harness();
  await panel.boot();
  panel.state.stage = 'review';
  panel.render();
  await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
  assert.equal(window.opened, 0, 'must not call window.open first');
  assert.deepEqual(calls, [{ type: 'openUrl', value: issueCreateUrl }]);
  assert.match(panel.state.notice, /手动填写、提交/);
});

test('a missing or non-true openUrl receipt fails explicitly without a success notice', async () => {
  for (const openUrlResult of [undefined, false, {}, 'ok', 1]) {
    const { panel, document } = harness({ openUrlResult });
    await panel.boot();
    panel.state.stage = 'review';
    panel.render();
    await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
    assert.equal(panel.state.notice, '', String(openUrlResult));
    assert.match(panel.state.error, /未确认打开 CodeHub 新建页/, String(openUrlResult));
  }
});

test('a rejected openUrl receipt stays handled while a slow draft save is pending', async () => {
  const { panel, document, releaseSave } = harness({ openUrlFails: true, slowSave: true });
  await panel.boot();
  panel.state.stage = 'review';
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
  const { panel, document, calls, events } = harness();
  await panel.boot();
  panel.state.stage = 'review';
  panel.state.dirty = true;
  panel.render();
  await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
  assert.deepEqual(events.slice(1, 3), [
    { kind: 'bridge', type: 'openUrl' },
    { kind: 'call', op: 'save' },
  ]);
  assert.equal(calls.filter(call => call.type === 'openUrl').length, 1);
  assert.equal(panel.state.dirty, false);
});

test('a failed open does not auto-copy and leaves the clipboard untouched', async () => {
  const { panel, document, calls } = harness({ openUrlFails: true });
  await panel.boot();
  panel.state.stage = 'review';
  panel.render();
  await click(findButton(document.getElementById('app'), '打开 CodeHub 新建页'));
  assert.deepEqual(calls, [{ type: 'openUrl', value: issueCreateUrl }]);
  assert.equal(calls.some(call => call.type.startsWith('clipboard.')), false);
  assert.match(panel.state.error, /宿主拒绝打开链接/);
});

test('a present analysis threadUrl is copied verbatim through clipboard.text only', async () => {
  const threadUrl = 'https://example.test/threads/analysis-1';
  const { panel, document, window, calls } = harness({
    analysis: { state: 'running', threadUrl, hash: 'hash-1', material: '' },
    clipboardResult: true,
  });
  await panel.boot();
  assert.equal(panel.state.stage, 'analysis');
  const button = findButton(document.getElementById('app'), '复制分析会话链接');
  assert.ok(button, 'analysis link copy action is rendered');
  await click(button);
  assert.deepEqual(calls, [{ type: 'clipboard.text', value: threadUrl }]);
  assert.equal(calls.some(call => call.type === 'openUrl'), false, 'copying must not open anything');
  assert.equal(window.opened, 0, 'copying must not use window.open');
  assert.equal(panel.state.error, '');
  assert.match(panel.state.notice, /已复制分析会话链接/);
});

test('only a true clipboard receipt reports the analysis link as copied', async () => {
  const threadUrl = 'https://example.test/threads/analysis-1';
  for (const clipboardResult of [false, undefined, {}, 'true', 1]) {
    const { panel, document, calls } = harness({
      analysis: { state: 'running', threadUrl, hash: 'hash-1', material: '' },
      clipboardResult,
    });
    await panel.boot();
    await click(findButton(document.getElementById('app'), '复制分析会话链接'));
    assert.equal(panel.state.notice, '', String(clipboardResult));
    assert.match(panel.state.error, /复制失败/, String(clipboardResult));
    assert.equal(calls.some(call => call.type === 'openUrl'), false, String(clipboardResult));
  }
});

test('a rejected clipboard write for the analysis link fails without opening anything', async () => {
  const { panel, document, window, calls } = harness({
    analysis: { state: 'running', threadUrl: 'https://example.test/threads/analysis-1', hash: 'hash-1', material: '' },
    clipboardFails: true,
  });
  await panel.boot();
  await click(findButton(document.getElementById('app'), '复制分析会话链接'));
  assert.equal(panel.state.notice, '');
  assert.match(panel.state.error, /复制失败/);
  assert.equal(calls.some(call => call.type === 'openUrl'), false);
  assert.equal(window.opened, 0);
});

test('a missing analysis threadUrl hides the copy action', async () => {
  const { panel, document } = harness({ analysis: { state: 'running', hash: 'hash-1', material: '' } });
  await panel.boot();
  assert.equal(panel.state.stage, 'analysis');
  assert.equal(findButton(document.getElementById('app'), '复制分析会话链接'), null);
});

test('boot does not write the clipboard or submit anything', async () => {
  const { panel, calls } = harness();
  await panel.boot();
  assert.deepEqual(calls, []);
  assert.equal(panel.state.stage, 'edit');
});

test('the built panel artifact contains the manual handoff and no window.open', async () => {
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
