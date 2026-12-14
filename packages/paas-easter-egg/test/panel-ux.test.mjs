import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const panelSource = await readFile(new URL('../ui/panel.js', import.meta.url), 'utf8');
const markup = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');
const css = await readFile(new URL('../ui/style.css', import.meta.url), 'utf8');
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const voucherId = 'paas-' + 'd'.repeat(32);
const NAME_REQUIRED = '请先填写你的名字后再导出专属 HTML 凭证';

function panelHarness({ recipientHandle = '', intent = '', download = true, clipboard = true, http } = {}) {
  const nodes = new Map();
  const make = id => ({
    id, textContent: '', innerHTML: '', hidden: id === 'unsigned' || id === 'personalize' || id === 'recipient-field',
    disabled: false, value: '', options: [], dataset: {}, open: false, focused: 0, scrolled: 0, listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; },
    replaceChildren(...children) { this.options = children; },
    append(child) { this.options.push(child); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    focus() { this.focused++; },
    scrollIntoView() { this.scrolled++; },
  });
  for (const id of ['preview', 'history', 'recipient', 'recipient-field', 'goal', 'theme', 'save', 'copy', 'download',
    'refresh', 'status', 'empty', 'personalize', 'unsigned', 'unsigned-reason', 'unsigned-retry', 'unsigned-refresh']) {
    nodes.set(id, make(id));
  }
  const item = {
    id: voucherId, number: 'PW-2026-DDDDDDDD', fingerprint: 'ABCDEF123456', createdAt: 100, issuedAt: 200,
    recipientHandle, userGoal: '', theme: 'white', seats: [{ role: 'architect', blessing: '已签' }],
  };
  const calls = [];
  const downloads = [];
  runInNewContext(panelSource, {
    document: {
      body: { dataset: { thread: 'campaign-thread', vision: '共同愿景', voucher: voucherId, intent } },
      getElementById: id => nodes.get(id),
    },
    window: { addEventListener() {} },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } },
    campaignBridge: {
      async call(body) {
        calls.push({ call: body });
        if (body.op === 'save') {
          return { items: [{ ...item, recipientHandle: body.recipientHandle, issued: true }], item: { ...item, recipientHandle: body.recipientHandle }, preview: '', unsigned: null };
        }
        if (body.op === 'consumed') return { cleared: true };
        return { items: [{ ...item, issued: true }], item, preview: '', unsigned: null };
      },
      async send(type, value) {
        calls.push({ send: type, ...value });
        if (type === 'http') return http ?? { status: 200, body: '<!doctype html><p>signed</p>' };
        return clipboard;
      },
      async downloadHtml(filename, text) { downloads.push({ filename, text }); return download; },
    },
    Intl,
  });
  return { nodes, calls, downloads, async settle() { await new Promise(resolve => setTimeout(resolve, 20)); } };
}

test('the name field, download, copy and status sit in one compact area above the credential card', () => {
  assert.ok(markup.includes('<footer class="workbench-actions">'), 'the action area keeps its compact footer shape');
  const actions = markup.indexOf('<footer class="workbench-actions">');
  const recipient = markup.indexOf('id="recipient"');
  const download = markup.indexOf('id="download"');
  const copy = markup.indexOf('id="copy"');
  const status = markup.indexOf('id="status"');
  const preview = markup.indexOf('<div id="preview">');
  assert.ok(actions > 0 && actions < recipient, 'the name field lives in the action area');
  assert.ok(recipient < download && copy < download, 'copy sits beside the primary download');
  assert.ok(status > 0 && status < preview, 'the status hint is part of the same area');
  assert.ok(download < preview, 'the primary download is above the credential card, not in a page footer');
  assert.doesNotMatch(markup, /<\/main>\s*<footer/iu, 'there is no page footer below the card');
  assert.match(css, /\.workbench-actions \{[^}]*border: 1px solid/u);
  assert.match(css, /\[data-attention="1"\]/u);
  assert.match(css, /@keyframes recipient-attention/u);
});

test('download and copy stay clickable without a name and explain what is missing', async () => {
  for (const id of ['download', 'copy']) {
    const h = panelHarness({ recipientHandle: '' });
    await h.settle();
    assert.equal(h.nodes.get(id).disabled, false, id + ' must not be disabled for a missing name');
    h.nodes.get(id).listeners.click();
    await h.settle();
    assert.equal(h.nodes.get('status').textContent, NAME_REQUIRED);
    assert.equal(h.nodes.get('recipient').focused, 1, 'the field is focused');
    assert.equal(h.nodes.get('recipient').scrolled, 1, 'the field is scrolled into view');
    assert.equal(h.nodes.get('recipient-field').dataset.attention, '1', 'the field is highlighted');
    assert.equal(h.calls.some(entry => entry.send === 'http' || entry.send === 'clipboard.text'), false);
    assert.deepEqual(h.downloads, []);
  }
});

test('entering a valid name clears the highlight and downloads the saved credential', async () => {
  const h = panelHarness({ recipientHandle: '' });
  await h.settle();
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.equal(h.nodes.get('recipient-field').dataset.attention, '1');
  h.nodes.get('recipient').value = '张三';
  h.nodes.get('recipient').listeners.input();
  assert.equal(h.nodes.get('recipient-field').dataset.attention, undefined, 'the highlight clears once the name is valid');
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.equal(h.nodes.get('status').textContent, '已发送下载。');
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].filename, 'PW-2026-DDDDDDDD.html');
});

test('a download the Host does not confirm fails explicitly', async () => {
  const h = panelHarness({ recipientHandle: '张三', download: false });
  await h.settle();
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.equal(h.nodes.get('status').textContent, '宿主未确认下载，请重试或检查下载权限。');
  assert.equal(h.downloads.length, 1);
});

test('a failing credential request is reported instead of silently ending', async () => {
  const h = panelHarness({ recipientHandle: '张三', http: { status: 500, body: '' } });
  await h.settle();
  h.nodes.get('download').listeners.click();
  await h.settle();
  assert.equal(h.nodes.get('status').textContent, '凭证导出失败，请重试。');
  assert.deepEqual(h.downloads, []);
});

test('copying the summary checks the clipboard receipt and reports failures', async () => {
  const ok = panelHarness({ recipientHandle: '张三', clipboard: true });
  await ok.settle();
  ok.nodes.get('copy').listeners.click();
  await ok.settle();
  assert.equal(ok.nodes.get('status').textContent, '已复制凭证摘要。');
  assert.deepEqual(ok.calls.filter(entry => entry.send === 'clipboard.text').length, 1);

  const denied = panelHarness({ recipientHandle: '张三', clipboard: false });
  await denied.settle();
  denied.nodes.get('copy').listeners.click();
  await denied.settle();
  assert.equal(denied.nodes.get('status').textContent, '复制失败：宿主未确认写入剪贴板，请重试。');
});

test('the bundled plugin version is the bumped prerelease', () => {
  assert.equal(pkg.version, '0.1.0-alpha.12');
  assert.match(markup, /id="download"/);
});
