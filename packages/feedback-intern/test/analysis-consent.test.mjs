import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisThreadId, createPanel } from '../ui/panel.js';
import { allText, click, createDocument, findButton } from './dom.mjs';

const issueCreateUrl = 'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new';
const threadUrl = 'http://127.0.0.1:4187/thread/run-1';
const draft = {
  version: 1, id: 'fb-1', owner: 'user', createdAt: 1, updatedAt: 2,
  report: { kind: 'bug', title: 'bug: 测试', body: 'draft body', attachments: [] },
};

function findRadio(node, value) {
  if (node.tagName === 'INPUT' && node.type === 'radio' && node.value === value) return node;
  for (const child of node.children) {
    const found = findRadio(child, value);
    if (found) return found;
  }
  return null;
}
function findTag(node, tag) {
  if (node.tagName === tag) return node;
  for (const child of node.children) {
    const found = findTag(child, tag);
    if (found) return found;
  }
  return null;
}
function findByLabel(node, label) {
  if (node.tagName === 'BUTTON' && node.getAttribute('aria-label') === label) return node;
  for (const child of node.children) {
    const found = findByLabel(child, label);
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
function hasDisabledAncestor(node) {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) if (parent.disabled) return true;
  return false;
}
function change(node, value = node.value) {
  const listener = node.listeners.change?.[0];
  if (!listener) throw new Error(`no change listener on ${node.tagName} ${node.value}`);
  return listener({ target: { value } });
}

function harness(options = {}) {
  const document = createDocument();
  const calls = [];
  const bridges = [];
  const window = {
    open() { throw new Error('window.open must not be used'); },
    confirm() { return true; },
  };
  const bridge = async (type, value) => {
    if (type === 'intent') return options.intent ?? null;
    bridges.push({ type, value });
    if (type === 'openThread') {
      if (options.openThreadFails) throw new Error('宿主拒绝打开会话');
      return 'openThreadResult' in options ? options.openThreadResult : true;
    }
    if (type === 'openUrl') return options.openUrlResult ?? true;
    if (type === 'clipboard.text') return options.clipboardResult ?? true;
    if (type === 'download') return options.downloadResult ?? true;
    return undefined;
  };
  const call = async input => {
    calls.push(input);
    if (input.op === 'bootstrap') {
      if (input.feedbackId === 'fb-2') {
        return {
          settings: { project: 'innersource/clowder-ai_G/clowder-ai', issueCreateUrl },
          draft: { ...draft, id: 'fb-2', report: { ...draft.report, body: 'draft two' } }, revision: 1, items: [],
          clients: [{ id: 'a', label: '成员甲', model: 'model-a' }], analysis: undefined,
        };
      }
      return {
        settings: { project: 'innersource/clowder-ai_G/clowder-ai', issueCreateUrl },
        draft: 'draft' in options ? options.draft : draft, revision: 1, items: [],
        clients: [{ id: 'a', label: '成员甲', model: 'model-a' }, { id: 'b', label: '成员乙', model: 'model-b' }],
        analysis: options.analysis,
      };
    }
    if (input.op === 'new') return {};
    if (input.op === 'save') {
      return {
        draft: {
          ...draft, report: input.report,
          ...(input.generatedReport ? { generatedReport: input.generatedReport } : {}),
        },
        revision: 2, items: [], selectionSaved: true,
        generatedReport: input.generatedReport, reportStale: false,
      };
    }
    if (input.op === 'prepare-analysis') {
      return {
        material: 'MATERIAL-CANARY',
        hash: `hash-${input.clientId}`,
        analysis: {
          id: 'run', state: 'prepared', clientId: input.clientId, hash: `hash-${input.clientId}`,
          material: 'MATERIAL-CANARY', threadUrl,
        },
      };
    }
    if (input.op === 'analyze') {
      return {
        analysis: {
          id: 'run', state: 'running', clientId: input.clientId, hash: input.hash,
          threadUrl, progress: '正在分析',
        },
      };
    }
    if (input.op === 'analysis-status') {
      const status = typeof options.statusAnalysis === 'function'
        ? await options.statusAnalysis(input)
        : options.statusAnalysis;
      return { analysis: status ?? { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', threadUrl } };
    }
    if (input.op === 'cancel-analysis') {
      return { analysis: { id: 'run', state: 'cancelled', error: '后端停止原因', clientId: 'a', hash: 'hash-a', threadUrl } };
    }
    throw new Error(`unexpected call ${input.op}`);
  };
  const reportPreview = (body, el) => el('article', { className: 'report-preview', text: body });
  const panel = createPanel({
    document, window, call, bridge, reportPreview, crypto,
    setTimeout: () => 0, clearTimeout: () => {},
  });
  return { panel, document, calls, bridges };
}

test('a prepared preview does not send by itself and only an explicit unchecked member choice starts analysis', async () => {
  const { panel, document, calls, bridges } = harness({
    analysis: { id: 'run', state: 'prepared', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl },
  });
  await panel.boot();
  assert.equal(panel.state.stage, 'analysis');
  assert.deepEqual(calls.map(call => call.op), ['bootstrap'], 'boot must not send');
  assert.deepEqual(bridges, [], 'boot must not open or copy');
  const app = document.getElementById('app');
  const first = findRadio(app, 'a');
  const second = findRadio(app, 'b');
  assert.ok(first && second, 'both members are offered');
  assert.equal(first.checked, false);
  assert.equal(second.checked, false);
  assert.equal(findButton(app, '打开分析会话').className, 'primary', 'the session action is the main action after preparation');
  await change(first);
  assert.deepEqual(calls.map(call => call.op), ['bootstrap', 'analyze']);
  assert.equal(calls.at(-1).feedbackId, 'fb-1', 'the send is bound to the saved draft');
  assert.equal(calls.at(-1).clientId, 'a');
  assert.equal(calls.at(-1).hash, 'hash-a');
  assert.equal(calls.at(-1).confirmed, true);
  assert.equal(calls.filter(call => call.op === 'analyze').length, 1, 'a member choice sends exactly once');
  assert.equal(panel.state.analysis.state, 'running');
});

test('choosing a different member after the preview re-prepares first so the confirmed hash matches the clicked member', async () => {
  const { panel, document, calls } = harness({
    analysis: { id: 'run', state: 'prepared', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl },
  });
  await panel.boot();
  await change(findRadio(document.getElementById('app'), 'b'));
  assert.deepEqual(calls.map(call => call.op), ['bootstrap', 'prepare-analysis', 'analyze']);
  const prepared = calls.find(call => call.op === 'prepare-analysis');
  const analyzed = calls.find(call => call.op === 'analyze');
  assert.equal(prepared.feedbackId, 'fb-1');
  assert.equal(prepared.revision, 1);
  assert.equal(prepared.clientId, 'b');
  assert.equal(analyzed.feedbackId, 'fb-1');
  assert.equal(analyzed.clientId, 'b');
  assert.equal(analyzed.hash, 'hash-b');
  assert.equal(analyzed.confirmed, true);
});

test('switching the member before the preview clears the prepared hash and only prepares, never sends', async () => {
  const { panel, document, calls } = harness({
    analysis: { id: 'run', state: 'prepared', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl },
  });
  await panel.boot();
  await click(findButton(document.getElementById('app'), '返回编辑'));
  const select = findTag(document.getElementById('app'), 'SELECT');
  select.value = 'b';
  await change(select);
  assert.equal(panel.state.analysis, undefined);
  assert.equal(panel.state.hash, '');
  await click(findButton(document.getElementById('app'), '生成分析报告'));
  assert.deepEqual(calls.map(call => call.op), ['bootstrap', 'prepare-analysis']);
  assert.equal(calls.at(-1).clientId, 'b');
  assert.equal(calls.some(call => call.op === 'analyze'), false, 'changing the member must not send');
});

test('analysis in progress keeps a disabled primary action, puts a labelled square stop on the progress line, and retains session actions', async () => {
  const { panel, document, calls, bridges } = harness({
    analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl, progress: '正在分析' },
  });
  await panel.boot();
  assert.deepEqual(calls.map(call => call.op), ['bootstrap']);
  const app = document.getElementById('app');
  const busy = findButton(app, '分析中…');
  assert.ok(busy);
  assert.equal(busy.className, 'primary');
  assert.equal(busy.disabled, true);
  assert.equal(busy.getAttribute('aria-busy'), 'true');
  const stop = findByLabel(app, '停止等待，保留草稿');
  assert.ok(stop, 'the stop control is named for keyboard and assistive access');
  assert.equal(stop.type, 'button');
  assert.equal(stop.className, 'stop-icon');
  assert.equal(stop.textContent, '■', 'the stop control is an icon, not a parallel text button');
  assert.equal(stop.getAttribute('title'), '停止等待，保留草稿');
  assert.equal(stop.disabled, false);
  assert.equal(hasDisabledAncestor(stop), false, 'the only actionable control must not sit under a disabled ancestor');
  assert.equal(stop.parentNode.className, 'notice analysis-progress');
  assert.equal(findButton(app, '停止等待'), null, 'no separate stop text is placed beside the main action');
  const open = findButton(app, '打开分析会话');
  assert.equal(open.className, 'secondary');
  assert.equal(findButton(app, '复制分析会话链接').className, 'secondary');
  await click(open);
  assert.deepEqual(bridges, [{ type: 'openThread', value: 'run-1' }], 'only the pure ID reaches the host');
  assert.equal(bridges.some(bridge => bridge.type === 'openUrl'), false, 'the session URL is never a navigation target');
  await click(findButton(app, '复制分析会话链接'));
  assert.deepEqual(bridges.at(-1), { type: 'clipboard.text', value: threadUrl });
  assert.equal(bridges.some(bridge => bridge.type === 'download'), false);
  await click(stop);
  assert.equal(calls.at(-1).op, 'cancel-analysis');
  assert.equal(calls.at(-1).feedbackId, 'fb-1');
  assert.equal(panel.state.analysis.state, 'cancelled');
  assert.equal(panel.state.report.body, 'draft body', 'stopping local waiting keeps the draft');
  assert.equal(panel.state.stage, 'analysis');
  assert.match(panel.state.notice, /已停止等待/);
  assert.equal(findByLabel(document.getElementById('app'), '停止等待，保留草稿'), null, 'the stop control is removed after cancellation');
  assert.ok(findButton(document.getElementById('app'), '打开分析会话'), 'the stopped run can still be opened');
  assert.ok(findButton(document.getElementById('app'), '复制分析会话链接'), 'the stopped run link can still be copied');
  assert.equal(calls.some(call => call.op === 'analyze'), false, 'rendering progress must not start a run');
});

test('a normally completed report opens its report view with the original description intact', async () => {
  const completed = {
    id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY',
    threadUrl, title: 'bug: 已完成', body: '# bug: 已完成\n\n分析报告正文',
  };
  const { panel, document, calls, bridges } = harness({
    analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl, progress: '正在分析' },
    statusAnalysis: completed,
  });
  await panel.boot();
  await panel.refreshAnalysis();
  assert.equal(panel.state.stage, 'report');
  assert.equal(panel.state.view, 'report');
  assert.equal(panel.state.generatedReport.body, completed.body, 'the report lives in its own field');
  assert.equal(panel.state.report.body, 'draft body', 'the original description is never overwritten');
  const app = document.getElementById('app');
  assert.equal(findButton(app, '打开 CodeHub 新建页').className, 'primary', 'the manual handoff stays the main action');
  assert.equal(findButton(app, '重新分析').className, 'secondary');
  assert.equal(findButton(app, '生成分析报告'), null, 'an existing report never offers generation again');
  assert.equal(findButton(app, '复制报告'), null, 'there is no whole-report copy action');
  await click(findButton(app, '查看分析会话'));
  assert.deepEqual(bridges.at(-1), { type: 'openThread', value: 'run-1' }, 'only the pure ID reaches the host');
  assert.equal(bridges.some(bridge => bridge.type === 'openUrl'), false, 'the session URL is never a navigation target');
  await click(findSeg(document.getElementById('app'), '原始描述'));
  assert.equal(panel.state.stage, 'input');
  assert.equal(panel.state.report.body, 'draft body', 'the description view shows the original text');
  assert.ok(findButton(document.getElementById('app'), '打开分析会话'), 'the description view keeps the session entry');
  assert.ok(findButton(document.getElementById('app'), '复制分析会话链接'));
  await click(findButton(document.getElementById('app'), '打开分析会话'));
  assert.deepEqual(bridges.at(-1), { type: 'openThread', value: 'run-1' });
  await click(findButton(document.getElementById('app'), '查看分析报告'));
  assert.equal(panel.state.stage, 'report');
  assert.equal(calls.some(call => call.op === 'analyze'), false, 'reviewing a completed report never resends');
});

test('switching or starting a draft drops the previous projected session', async () => {
  const { panel, document, calls } = harness({
    analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl, progress: '正在分析' },
  });
  await panel.boot();
  assert.ok(findButton(document.getElementById('app'), '打开分析会话'));
  await panel.loadDraft('fb-2');
  assert.equal(panel.state.feedbackId, 'fb-2');
  assert.equal(panel.state.analysis, undefined);
  assert.equal(findButton(document.getElementById('app'), '打开分析会话'), null, 'the old session must not follow another draft');
  assert.equal(findButton(document.getElementById('app'), '复制分析会话链接'), null);
  await panel.loadDraft('fb-1');
  assert.ok(findButton(document.getElementById('app'), '打开分析会话'));
  await panel.startNew();
  assert.equal(panel.state.feedbackId, undefined);
  assert.equal(panel.state.analysis, undefined);
  assert.equal(findButton(document.getElementById('app'), '打开分析会话'), null, 'a new draft starts without a session');
  assert.equal(findButton(document.getElementById('app'), '复制分析会话链接'), null);
  assert.equal(calls.filter(call => call.op === 'new').length, 1);
});

test('bootstrap without a draft ignores a projected analysis and stays on the description view', async () => {
  const { panel, document, calls, bridges } = harness({
    draft: null,
    analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl, progress: '正在分析' },
  });
  await panel.boot();
  assert.equal(panel.state.stage, 'input');
  assert.equal(panel.state.analysis, undefined);
  assert.deepEqual(calls.map(call => call.op), ['bootstrap'], 'an unbound analysis must not poll or send');
  assert.equal(findButton(document.getElementById('app'), '打开分析会话'), null);
  assert.equal(findButton(document.getElementById('app'), '复制分析会话链接'), null);
  assert.deepEqual(bridges, []);
});

test('a late analysis status for a previous draft never overwrites the switched draft', async () => {
  let releaseStatus;
  const pendingStatus = new Promise(resolve => { releaseStatus = resolve; });
  const { panel, document, bridges } = harness({
    analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl, progress: '正在分析' },
    statusAnalysis: () => pendingStatus,
  });
  await panel.boot();
  const pending = panel.refreshAnalysis();
  await panel.loadDraft('fb-2');
  releaseStatus({
    id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', threadUrl,
    title: 'bug: 迟到报告', body: 'LATE-BODY',
  });
  assert.equal(await pending, undefined, 'the stale answer is discarded');
  assert.equal(panel.state.feedbackId, 'fb-2');
  assert.equal(panel.state.analysis, undefined);
  assert.equal(panel.state.report.body, 'draft two', 'the switched draft keeps its own report');
  assert.equal(panel.state.stage, 'input');
  assert.equal(panel.state.notice, '已打开草稿');
  const app = document.getElementById('app');
  assert.equal(findButton(app, '打开分析会话'), null);
  assert.equal(findButton(app, '复制分析会话链接'), null);
  assert.deepEqual(bridges, [], 'a discarded result never copies or opens');
  await assert.rejects(() => panel.copyAnalysisLink());
  assert.deepEqual(bridges, []);
});

test('a late analysis status after stopping waiting is discarded and the stopped draft stays usable', async () => {
  let releaseStatus;
  const pendingStatus = new Promise(resolve => { releaseStatus = resolve; });
  const { panel, document, bridges } = harness({
    analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl, progress: '正在分析' },
    statusAnalysis: () => pendingStatus,
  });
  await panel.boot();
  const pending = panel.refreshAnalysis();
  await panel.cancelAnalysis();
  releaseStatus({
    id: 'run', state: 'ready', clientId: 'a', hash: 'hash-a', threadUrl,
    title: 'bug: 迟到报告', body: 'LATE-BODY',
  });
  assert.equal(await pending, undefined, 'a stop invalidates the in-flight answer');
  assert.equal(panel.state.analysis.state, 'cancelled');
  assert.equal(panel.state.report.body, 'draft body', 'stopping keeps the draft');
  assert.equal(panel.state.stage, 'analysis');
  assert.match(panel.state.notice, /已停止等待/);
  const app = document.getElementById('app');
  assert.equal(findByLabel(app, '停止等待，保留草稿'), null, 'the stop control is gone');
  await click(findButton(app, '打开分析会话'));
  assert.deepEqual(bridges.at(-1), { type: 'openThread', value: 'run-1' }, 'the valid session still opens');
  await click(findButton(app, '复制分析会话链接'));
  assert.deepEqual(bridges.at(-1), { type: 'clipboard.text', value: threadUrl }, 'the valid session still copies');
});

test('a missing or untrusted session offers neither open nor copy and never reaches a bridge', async () => {
  for (const analysis of [
    { id: 'run', state: 'running', hash: 'hash-a', material: '', progress: '正在分析' },
    { id: 'run', state: 'running', hash: 'hash-a', material: '', progress: '正在分析', threadUrl: 'javascript:alert(1)' },
    { id: 'run', state: 'running', hash: 'hash-a', material: '', progress: '正在分析', threadUrl: 'https://host.example/thread/1/extra' },
  ]) {
    const { panel, document, bridges } = harness({ analysis });
    await panel.boot();
    const app = document.getElementById('app');
    assert.equal(findButton(app, '打开分析会话'), null, String(analysis.threadUrl));
    assert.equal(findButton(app, '复制分析会话链接'), null, String(analysis.threadUrl));
    assert.deepEqual(bridges, [], String(analysis.threadUrl));
    await assert.rejects(() => panel.copyAnalysisLink(), String(analysis.threadUrl));
    assert.deepEqual(bridges, [], 'an invalid URL must never reach clipboard.text');
    assert.equal(panel.state.error, '', String(analysis.threadUrl));
  }
});

test('a local HTTP session opens through openThread with a pure ID, never through openUrl', async () => {
  const { panel, document, bridges } = harness({
    analysis: { id: 'run', state: 'prepared', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl },
  });
  await panel.boot();
  assert.equal(findButton(document.getElementById('app'), '打开分析会话').className, 'primary');
  const pending = click(findButton(document.getElementById('app'), '打开分析会话'));
  assert.deepEqual(bridges, [{ type: 'openThread', value: 'run-1' }], 'the bridge is called directly in the click, before any await');
  await pending;
  assert.deepEqual(bridges, [{ type: 'openThread', value: 'run-1' }]);
  assert.equal(bridges[0].value.includes('/'), false);
  assert.equal(bridges.some(bridge => bridge.type === 'openUrl'), false);
  assert.match(panel.state.notice, /已请求宿主打开分析会话/);
});

test('a non-true openThread receipt fails explicitly without a success notice or an automatic copy', async () => {
  for (const openThreadResult of [false, undefined, {}, 'true', 1]) {
    const { panel, document, bridges } = harness({
      openThreadResult,
      analysis: { id: 'run', state: 'prepared', clientId: 'a', hash: 'hash-a', material: '', threadUrl },
    });
    await panel.boot();
    await click(findButton(document.getElementById('app'), '打开分析会话'));
    assert.equal(panel.state.notice, '', String(openThreadResult));
    assert.match(panel.state.error, /未确认打开分析会话/, String(openThreadResult));
    assert.deepEqual(bridges, [{ type: 'openThread', value: 'run-1' }], String(openThreadResult));
  }
});

test('a rejected openThread stays handled and leaves the session copy available', async () => {
  const { panel, document, bridges } = harness({
    openThreadFails: true,
    analysis: { id: 'run', state: 'prepared', clientId: 'a', hash: 'hash-a', material: '', threadUrl },
  });
  await panel.boot();
  await click(findButton(document.getElementById('app'), '打开分析会话'));
  assert.match(panel.state.error, /宿主拒绝打开会话/);
  assert.equal(panel.state.notice, '');
  assert.ok(findButton(document.getElementById('app'), '复制分析会话链接'));
  await click(findButton(document.getElementById('app'), '复制分析会话链接'));
  assert.deepEqual(bridges.at(-1), { type: 'clipboard.text', value: threadUrl }, 'a valid session stays manually copyable after a refused open');
  assert.equal(bridges.some(bridge => bridge.type === 'openUrl'), false);
});

test('only the exact Host http(s) /thread/<id> shape yields a pure session ID', () => {
  for (const [url, id] of [
    ['http://127.0.0.1:4187/thread/run-1', 'run-1'],
    ['https://host.example/thread/a-b_C9', 'a-b_C9'],
    ['http://[::1]:4187/thread/0', '0'],
    ['https://host.example:8443/thread/1', '1'],
    [`https://host.example/thread/${'a'.repeat(200)}`, 'a'.repeat(200)],
  ]) assert.equal(analysisThreadId(url), id, url);

  for (const url of [
    undefined, null, '', 'not a url', 'javascript:alert(1)', 'ftp://host.example/thread/1',
    'https://user:pass@host.example/thread/1',
    'https://host.example/thread/1?x=1', 'https://host.example/thread/1#x',
    'https://host.example/thread/%31', 'https://host.example/thread/1%2f2',
    'https://host.example/thread/../thread/1', 'https://host.example/thread/1/..',
    'https://host.example/thread/./1', 'https://host.example/thread/1/extra',
    'https://host.example/thread/1/', 'https://host.example/thread//1',
    'https://host.example/threads/1', 'https://host.example/thread/a.b',
    'https://host.example/thread/1\\2', 'https://host.example/thread/1 ',
    `https://host.example/thread/${'a'.repeat(201)}`,
  ]) assert.equal(analysisThreadId(url), undefined, String(url));
});

test('an invalid session URL hides both actions and a direct copy stays off the clipboard', async () => {
  for (const invalidUrl of [
    'javascript:alert(1)', 'https://user:pass@host.example/thread/1',
    'https://host.example/thread/1?x=1', 'https://host.example/thread/1#x',
    'https://host.example/thread/%31', 'https://host.example/thread/1/extra',
  ]) {
    const { panel, document, bridges } = harness({
      analysis: { id: 'run', state: 'running', clientId: 'a', hash: 'hash-a', material: '', threadUrl: invalidUrl, progress: '正在分析' },
    });
    await panel.boot();
    const app = document.getElementById('app');
    assert.equal(findButton(app, '打开分析会话'), null, invalidUrl);
    assert.equal(findButton(app, '复制分析会话链接'), null, invalidUrl);
    assert.deepEqual(bridges, [], invalidUrl);
    await assert.rejects(() => panel.copyAnalysisLink(), invalidUrl);
    await assert.rejects(() => panel.openAnalysisSession(), invalidUrl);
    assert.deepEqual(bridges, [], `${invalidUrl} must not reach openThread or clipboard.text`);
    assert.equal(panel.state.error, '', invalidUrl);
  }
});

test('a rejected analysis lists the backend error, keeps the draft and offers retry plus the explicit un-investigated summary', async () => {
  const { panel, document, calls, bridges } = harness({
    analysis: { id: 'run', state: 'failed', error: '后端分析失败原因', clientId: 'a', hash: 'hash-a', material: 'MATERIAL-CANARY', threadUrl },
  });
  await panel.boot();
  assert.equal(panel.state.stage, 'analysis');
  assert.equal(panel.state.report.body, 'draft body', 'the draft is retained');
  const app = document.getElementById('app');
  const text = allText(app);
  assert.match(text, /后端分析失败原因/);
  assert.match(text, /未排查/);
  assert.doesNotMatch(text, /MATERIAL-CANARY/);
  assert.equal(findButton(app, '打开分析会话').className, 'secondary');
  await click(findButton(app, '复制摘要（未排查）'));
  const copied = bridges.find(bridge => bridge.type === 'clipboard.text').value;
  assert.match(copied, /^> \*\*摘要稿（未排查）\*\*/);
  assert.match(copied, /后端分析失败原因/);
  assert.match(copied, /draft body/);
  assert.doesNotMatch(copied, /MATERIAL-CANARY/);
  await click(findButton(app, '导出摘要（未排查）'));
  const download = bridges.find(bridge => bridge.type === 'download').value;
  assert.equal(download.filename, 'feedback-summary-unchecked.md');
  assert.match(download.text, /未排查/);
  assert.match(download.text, /draft body/);
  assert.doesNotMatch(download.text, /MATERIAL-CANARY/);
  assert.equal(calls.some(call => call.op === 'analyze'), false);
  await click(findButton(app, '重新准备材料'));
  assert.equal(calls.at(-1).op, 'prepare-analysis');
  assert.equal(calls.at(-1).feedbackId, 'fb-1');
  assert.equal(calls.at(-1).clientId, 'a');
  assert.equal(calls.some(call => call.op === 'analyze'), false, 'retry prepares again instead of reusing the failed run');
});
