import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const preview = await readFile(join(root, 'test-output', 'preview.html'));
const profile = await mkdtemp(join(root, 'test-output', 'chrome-cdp-'));
const errors = [];
const previewServer = createServer((_request, response) => {
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': 'sandbox allow-scripts',
  }).end(preview);
});
previewServer.listen(0, '127.0.0.1').unref();
await once(previewServer, 'listening');
const previewUrl = 'http://127.0.0.1:' + previewServer.address().port + '/preview.html';

const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=1440,1000',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let chromeError;
const chromeExited = new Promise((resolve) => {
  chrome.once('exit', resolve);
  chrome.once('error', (error) => {
    chromeError = error;
    resolve();
  });
});

async function target() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (chromeError) throw chromeError;
    try {
      const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0].trim();
      if (!/^\d+$/u.test(port)) continue;
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
      const list = await response.json();
      const page = list.find((item) => item.type === 'page' && item.url === 'about:blank');
      if (page) return page;
    } catch {
      // Chrome is still starting.
    }
    await sleep(250);
  }
  throw new Error('Chrome DevTools target did not appear');
}

let socket;
let sequence = 0;
const pending = new Map();

function handleMessage(event) {
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.exceptionThrown') {
    errors.push(message.params.exceptionDetails.text || 'runtime exception');
  }
  if (message.id === undefined) return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  clearTimeout(waiter.timer);
  if (message.error) waiter.reject(new Error(message.error.message));
  else waiter.resolve(message.result);
}

function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Chrome DevTools timed out on ' + method));
    }, 12000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed');
  }
  return result.result?.value;
}

async function waitFor(expression, label) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await evaluate(expression)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function pass(label) {
  console.log(`PASS ${label}`);
}

async function screenshot(name) {
  const capture = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  await writeFile(join(root, 'test-output', name), Buffer.from(capture.data, 'base64'));
}

const esc = "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))";
const scrollPosition = "(document.querySelector('.page-scroll') || document.scrollingElement).scrollTop";
const noHorizontalOverflow = "document.documentElement.scrollWidth <= innerWidth && document.querySelector('.page-scroll').scrollWidth <= innerWidth";

async function openGovernance(tab) {
  const trigger = `[data-governance-tab="${tab}"]`;
  await evaluate(`document.querySelector('${trigger}').click()`);
  await waitFor(`!document.querySelector('#governance-drawer').hidden && !document.querySelector('#governance-panel-${tab}').hidden`, `governance panel ${tab}`);
  assert.equal(await evaluate("document.querySelectorAll('#governance-drawer [role=tabpanel]:not([hidden])').length"), 1);
}

async function sendTrashSearch(value) {
  await evaluate(`document.querySelector('#conversation-trash-search').value=${JSON.stringify(value)};
    document.querySelector('#conversation-trash-search').dispatchEvent(new Event('input'))`);
}

try {
  const page = await target();
  socket = new WebSocket(page.webSocketDebuggerUrl);
  socket.addEventListener('message', handleMessage);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome DevTools socket did not open')), 8000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('Chrome DevTools socket could not connect'));
    }, { once: true });
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: previewUrl + '?state=empty' });
  await waitFor("document.querySelector('#empty .empty-title')?.textContent === '还没有扫描结果'", 'empty page');
  assert.equal(await evaluate("[...document.querySelectorAll('button')].filter(button => !button.closest('[hidden]') && button.textContent === '开始扫描').length"), 1);
  assert.equal(await evaluate("document.querySelectorAll('#governance-cards button').length"), 3);
  assert.equal(await evaluate("document.querySelector('#governance-cards').closest('[hidden]') === null"), true);
  assert.equal(await evaluate("document.querySelector('#data').hidden"), true);
  await screenshot('empty-dsh-light.png');
  pass('first scan has a single visible entry point');
  await send('Page.navigate', { url: previewUrl });
  await waitFor("document.querySelector('#totals .stat-value') !== null", 'initial screen');
  await waitFor("document.querySelectorAll('#files-table tbody tr').length === 50", 'first file page');
  const initialRequests = await evaluate("window.__sgRequests || []");
  assert.ok(initialRequests.some((request) => request.method === 'GET' && request.path === 'overview'));
  assert.ok(initialRequests.every((request) => request.method !== 'POST' || (request.path === 'scan' && request.body?.query)),
    'opening must never start a scan or governance action implicitly');
  await waitFor("document.documentElement.dataset.theme === 'light'", 'DSH light theme');
  assert.equal(await evaluate("document.querySelector('.page-head').getBoundingClientRect().height"), 52);
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.hero-card')).backgroundColor"), 'rgb(255, 255, 255)');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#governance-cards')).backgroundColor"), 'rgb(249, 250, 251)');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('#scan-btn')).backgroundColor"), 'rgb(15, 17, 21)');
  assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--focus').trim()"), '#4176e6');
  assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--switch-on').trim()"), '#4176e6');
  assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--info').trim()"), '#4176e6');
  assert.ok(await evaluate(noHorizontalOverflow));
  await screenshot('panorama-dsh-light.png');
  pass('DSH light uses resolved white cards, subtle surfaces, near-black scan and blue focus');

  await evaluate("document.querySelector('#files-section').scrollIntoView({block:'start',behavior:'instant'})");
  const beforeGovernance = await evaluate(scrollPosition);
  assert.ok(beforeGovernance > 0, 'start below the dashboard cards');
  await openGovernance('policy');
  assert.equal(await evaluate("document.querySelector('#governance-drawer').getBoundingClientRect().width"), 580);
  assert.equal(await evaluate(scrollPosition), beforeGovernance);
  await evaluate("document.querySelector('[data-governance-panel=isolation]').click()");
  await waitFor("!document.querySelector('#governance-panel-isolation').hidden", 'switch to isolation');
  assert.equal(await evaluate(scrollPosition), beforeGovernance);
  await evaluate(esc);
  await waitFor("document.querySelector('#governance-drawer').hidden", 'Esc closes governance drawer');
  assert.equal(await evaluate(scrollPosition), beforeGovernance);
  assert.equal(await evaluate("document.activeElement.dataset.governanceTab"), 'policy');
  await evaluate("(document.querySelector('.page-scroll') || document.scrollingElement).scrollTo(0, 0)");
  pass('opening, switching and closing governance preserves scroll and restores card focus');

  await openGovernance('policy');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 32, y: 80, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 32, y: 80, button: 'left', clickCount: 1 });
  assert.deepEqual(await evaluate(`[document.querySelector('#governance-drawer').hidden,
    document.activeElement.dataset.governanceTab, ${scrollPosition}]`), [true, 'policy', 0]);
  pass('clicking the governance scrim closes it and restores card focus');

  await openGovernance('isolation');
  await waitFor("document.querySelectorAll('#retention-items .retention-row').length===2",'account quarantine');
  assert.match(await evaluate("document.querySelector('#governance-isolation-summary').textContent"), /2/u);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#retention-items progress')].map(p=>p.max)"), [14, 14]);
  await screenshot('governance-isolation.png');
  await evaluate("document.querySelector('.retention-row .danger-text').click()");
  await waitFor("document.querySelector('#retention-confirm').open",'single item confirmation');
  assert.match(await evaluate("document.querySelector('#retention-target').textContent"),/第一工位/u);
  await screenshot('retention-confirm.png');
  await evaluate("document.querySelector('#retention-confirm [value=cancel]').click()");
  assert.equal(await evaluate("window.__sgRequests.filter(r=>r.path==='retention'&&r.method==='POST').length"),0);
  await evaluate("document.querySelector('.retention-row button').click()");
  await waitFor("document.querySelectorAll('.retention-row').length===1 && document.querySelector('#retention-status').textContent.includes('已恢复')",'restore selected item');
  await evaluate("document.querySelector('.retention-row .danger-text').click();document.querySelector('#retention-purge').click()");
  await waitFor("document.querySelectorAll('.retention-row').length===0 && document.querySelector('#retention-status').textContent.includes('已永久清理')",'confirmed purge');
  const changes=await evaluate("window.__sgRequests.filter(r=>r.path==='retention' && r.method==='POST').map(r=>r.body)");
  assert.equal(changes.length,2);
  assert.notEqual(changes[0].id,changes[1].id);
  assert.deepEqual(changes[1],{action:'purge',id:changes[1].id,confirmItemId:changes[1].id});
  await evaluate("document.querySelector('#governance-close').click()");
  pass('quarantine dialog cancellation, exact original-path restoration and confirmed single-item purge');
  await openGovernance('policy');
  await waitFor("document.querySelector('#worktree-policy-settings').hidden === false", 'policy settings');
  assert.equal(await evaluate("document.querySelector('#worktree-policy-auto').checked"), false);
  assert.equal(await evaluate("document.querySelector('#worktree-policy-prompt').checked"), true);
  await evaluate("document.querySelector('#worktree-retain').value='0'; document.querySelector('#worktree-policy-auto').click(); document.querySelector('#worktree-policy-save').click()");
  await waitFor("document.querySelector('#worktree-policy-status').textContent.includes('先预演')", 'automatic isolation blocked before preview');
  assert.ok(await evaluate("!window.__sgRequests.some(r=>r.body?.action==='save-policy')"));
  await evaluate("document.querySelector('#worktree-policy-preview button').click()");
  await waitFor("document.querySelector('#worktree-policy-status').textContent === '预演完成。'", 'policy preview');
  assert.match(await evaluate("document.querySelector('#worktree-policy-results').textContent"), /保留 · 活跃工位/u);
  assert.match(await evaluate("document.querySelector('#worktree-policy-results').textContent"), /工位文件写入/u);
  assert.match(await evaluate("document.querySelector('#worktree-policy-results').textContent"), /建议隔离 · 已合入工位/u);
  assert.deepEqual(await evaluate("window.__sgRequests.find(r=>r.body?.action==='preview').body"), { action: 'preview', retain: 0 });
  await screenshot('governance-policy.png');
  await evaluate("document.querySelector('#worktree-policy-save').click()");
  await waitFor("document.querySelector('#worktree-policy-status').textContent === '自动隔离已启用。'", 'policy save receipt');
  assert.match(await evaluate("document.querySelector('#governance-policy-summary').textContent"), /0/u);
  assert.deepEqual(await evaluate("window.__sgRequests.filter(r=>r.body?.action==='save-policy').at(-1).body.value"),
    { retain: 0, automatic: true, promptManual: true });
  await evaluate("document.querySelector('#worktree-policy-results button').click()");
  await waitFor("document.querySelector('#storage-confirm').open", 'single worktree isolation');
  await evaluate(`new Promise(resolve => {
    const dialog = document.querySelector('#storage-confirm');
    dialog.addEventListener('close', () => resolve(), { once: true });
    dialog.querySelector('[value=cancel]').click();
  })`);
  assert.ok(await evaluate("!window.__sgRequests.some(r=>r.body?.action==='isolate')"));
  await evaluate("document.querySelector('#worktree-policy-results button').click()");
  await waitFor("document.querySelector('#storage-confirm').open", 'manual isolation confirmation reopened');
  await evaluate("document.querySelector('#storage-confirm [value=confirm]').click()");
  await waitFor("document.querySelector('#worktree-policy-status').textContent.includes('已隔离')", 'isolation receipt');
  assert.equal(await evaluate("window.__sgRequests.find(r=>r.body?.action==='isolate').body.confirmItemId"), 'fixture-isolate');
  await evaluate("document.querySelector('#governance-close').click()");
  pass('policy previews protected worktrees, guards automatic isolation and saves confirmed settings');
  await openGovernance('conversations');
  await waitFor("document.querySelector('#conversation-archive-items button')", 'archived conversations');
  await waitFor("document.querySelector('#conversation-trash-items button')", 'conversation trash shown alongside archive');
  assert.match(await evaluate("document.querySelector('#conversation-trash-items').textContent"), /项目\/回收站/u);
  assert.match(await evaluate("document.querySelector('#conversation-trash-items').textContent"), /删除时间.*12/u);
  assert.match(await evaluate("document.querySelector('#conversation-trash-count').textContent"), /1/u);
  await screenshot('governance-conversations.png');
  await evaluate("document.querySelector('#conversation-archive-items button').click()");
  await waitFor("document.querySelector('#storage-confirm').open", 'unarchive confirmation');
  await evaluate("document.querySelector('#storage-confirm [value=confirm]').click()");
  await waitFor("document.querySelector('#conversation-archive-status').textContent.includes('没有已归档会话')", 'unarchive receipt');
  pass('an archived conversation requires explicit confirmation before returning to the list');
  await evaluate(`window.__sgArchived=Array.from({length:51}, (_,i)=>({
    threadId:'fixture-'+i,title:'存量归档 '+i,projectPath:i===50?'项目/复核':'项目/近期'
  })); document.querySelector('#conversation-archive-search button').click()`);
  await waitFor("document.querySelector('#conversation-archive-items').children.length===50", 'first archive page');
  await evaluate("document.querySelector('#conversation-archive-more').click()");
  await waitFor("document.querySelector('#conversation-archive-items').children.length===51", 'load older archives');
  await evaluate(`const archiveFilter=document.querySelector('#conversation-archive-search');
    archiveFilter.elements.query.value='存量归档'; archiveFilter.elements.project.value='复核';
    archiveFilter.elements.project.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  await waitFor("document.querySelector('#conversation-archive-items').children.length===1 && document.querySelector('#conversation-archive-items').textContent.includes('项目/复核')", 'search beyond the first archive page');
  pass('archive filtering searches older owned rows and preserves paging');
  await evaluate("window.__sgRestoreConflict=true");
  await waitFor("document.querySelector('#conversation-trash-items button')", 'conversation trash');
  await evaluate("document.querySelector('#conversation-trash-items button').click()");
  await waitFor("document.querySelector('#storage-confirm').open", 'restore plan');
  await evaluate("document.querySelector('#storage-confirm [value=confirm]').click()");
  await waitFor("document.querySelector('#notice').textContent.includes('原执行记录路径已被占用')", 'restore conflict');
  await evaluate("window.__sgRestoreConflict=false; document.querySelector('#conversation-trash-items button').click()");
  await waitFor("document.querySelector('#storage-confirm').open", 'new restore plan');
  await evaluate("document.querySelector('#storage-confirm [value=confirm]').click()");
  await waitFor("document.querySelector('#conversation-trash-status').textContent.includes('回收站为空')", 'restore receipt');
  pass('conversation restore exposes an occupied path and can retry');

  await evaluate(`window.__sgTrash = Array.from({length:51}, (_, index) => ({
    threadId:'trash-'+index, title:index === 50 ? '较早的第 51 条回收会话' : '近期回收会话 '+index
  })); document.querySelector('#governance-close').click();`);
  await openGovernance('conversations');
  await waitFor("document.querySelector('#conversation-trash-items').children.length===50", 'first trash page');
  assert.match(await evaluate("document.querySelector('#conversation-trash-items li').textContent"), /项目归属未提供/u);
  await evaluate("document.querySelector('#conversation-trash-more').click()");
  await waitFor("document.querySelector('#conversation-trash-items').children.length===51", 'older trash records');
  await sendTrashSearch('第 51 条');
  await waitFor("document.querySelector('#conversation-trash-items').children.length===1 && document.querySelector('#conversation-trash-items').textContent.includes('第 51 条')", 'live trash search');
  assert.match(await evaluate("document.querySelector('#conversation-trash-count').textContent"), /1/u);
  await evaluate("document.querySelector('#conversation-trash-items li:last-child button').click()");
  await waitFor("document.querySelector('#storage-confirm').open && document.querySelector('#storage-confirm').textContent.includes('第 51 条')", 'older restore plan');
  await evaluate("document.querySelector('#storage-confirm [value=confirm]').click()");
  await waitFor("window.__sgTrash.length === 50", 'older item restored');
  await sendTrashSearch('');
  await waitFor("document.querySelector('#conversation-trash-items').children.length===50 && document.querySelector('#conversation-trash-more').hidden", 'trash restores the remaining rows after clearing search');
  assert.ok(await evaluate("window.__sgRequests.some(r=>r.path==='conversation-lifecycle' && r.body.action==='plan' && r.body.threadId==='trash-50')"));
  await evaluate("document.querySelector('#governance-close').click()");
  pass('trash loads, finds and restores the older 51st item');

  const totals = await evaluate("Array.from(document.querySelectorAll('#totals .stat-value')).map(n=>n.textContent)");
  assert.ok(totals.some((value) => /TB|GB/.test(value)), `totals should show bytes: ${totals}`);
  assert.equal(await evaluate("document.querySelectorAll('#files-table tbody tr').length"), 50);
  assert.match(await evaluate("document.querySelector('#pager').textContent"), /13,970/u);
  pass('first page shows totals, 50 rows and the full pager count');

  assert.equal(await evaluate("document.querySelector('#totals .stat-label').textContent"), '磁盘占用');
  assert.deepEqual(
    await evaluate("Array.from(document.querySelectorAll('#files-table th.num')).map(th => th.textContent)"),
    ['磁盘占用', '文件大小'],
  );
  assert.match(await evaluate("document.querySelector('.capacity-note').textContent"), /稀疏或压缩/u);
  pass('disk usage is the primary metric and the first numeric file column');

  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /重复路径/u);
  pass('duplicate path note is visible');

  await evaluate("document.querySelector('#unscanned summary').click()");
  await waitFor("document.querySelectorAll('.omission-chip').length > 1", 'omission groups');
  assert.match(await evaluate("document.querySelector('#unscanned').textContent"), /工作树登记缺失\/不可用/u);
  assert.match(await evaluate("document.querySelector('#unscanned').textContent"), /依赖链接\/跨卷目录/u);
  assert.match(await evaluate("document.querySelector('.omission-summary').textContent"), /当前可见|依赖链接/u);
  assert.match(await evaluate("document.querySelector('#unscanned').textContent"), /目标文件若已通过实际路径扫描到，已计入磁盘占用/u);
  await screenshot('unscanned-groups.png');
  pass('unscanned entries are grouped by worktree vs junction reason');

  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 440, deviceScaleFactor: 1, mobile: false });
  await waitFor("innerHeight === 440", "compact viewport");
  await evaluate("document.querySelectorAll('.file-row')[24].scrollIntoView({block:'center',behavior:'instant'})");
  const beforeDetails = await evaluate(scrollPosition);
  assert.ok(beforeDetails > 500, 'start deep in the file list');
  const rowPath = (index) => evaluate("document.querySelectorAll('.file-row')[" + index + "].getAttribute('aria-label')");
  const drawerPath = () => evaluate("document.querySelector('.drawer-path').textContent");
  for (const index of [24, 25]) {
    await evaluate("document.querySelectorAll('.file-row')[" + index + "].click()");
    await waitFor("document.querySelector('#drawer').hidden === false", 'file drawer');
    assert.equal(await drawerPath(), await rowPath(index));
    assert.equal(await evaluate(scrollPosition), beforeDetails, 'opening details preserves the list scroll');
  }
  assert.equal(await evaluate("document.scrollingElement.scrollTop"), 0, 'the list scrolls inside its pane');
  await evaluate("document.querySelector('#drawer').scrollTop = 100");
  assert.ok(await evaluate("document.querySelector('#drawer').scrollTop > 0"), 'details can scroll independently');
  assert.equal(await evaluate(scrollPosition), beforeDetails);
  await evaluate("document.querySelector('#drawer .drawer-actions button').click()");
  await waitFor("window.__sgCopied === document.querySelector('.drawer-path').textContent", 'copy path through Host bridge');
  await evaluate(esc);
  await waitFor("document.querySelector('#drawer').hidden === true", 'drawer close');
  assert.equal(await evaluate(scrollPosition), beforeDetails, 'closing details preserves the list scroll');
  assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), await rowPath(25));
  await send('Emulation.clearDeviceMetricsOverride');
  await evaluate("(document.querySelector('.page-scroll') || document.scrollingElement).scrollTo(0, 0); document.querySelector('.file-row').click()");
  await waitFor("!document.querySelector('#drawer').hidden", 'file detail screenshot');
  await screenshot('file-detail.png');
  await evaluate(esc);
  pass('opening, switching, scrolling, copying and closing details preserve the list position');

  const stack = '#categories .capacity-stack';
  const tempSegment = `${stack} [data-category=temp]`;
  assert.equal(await evaluate(`document.querySelector('${stack}').getBoundingClientRect().height`), 28);
  assert.equal(await evaluate(`new Set([...document.querySelectorAll('${stack} button')].map(button=>getComputedStyle(button).backgroundColor)).size`), 6);
  await evaluate(`
    window.__sgStack = document.querySelector('${stack}');
    window.__sgSegment = document.querySelector('${tempSegment}');
    window.__sgSegment.dispatchEvent(new PointerEvent('pointerenter'));
  `);
  assert.match(await evaluate("document.querySelector('.capacity-readout').textContent"), /临时文件.*磁盘占用/u);
  assert.ok(await evaluate(`document.querySelector('${stack}') === window.__sgStack
    && document.querySelector('${tempSegment}') === window.__sgSegment`));
  await evaluate(`document.querySelector('${tempSegment}').click()`);
  await waitFor("document.querySelector('#category-filters [aria-pressed=true]').dataset.category === 'temp'", 'category filter');
  await waitFor("/筛选后/.test(document.querySelector('#result-count').textContent)", 'filtered count');
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /1,600 个文件/u);
  assert.equal(await evaluate("document.querySelector('.capacity-legend [data-category=temp]').getAttribute('aria-pressed')"), 'true');
  assert.equal(await evaluate("document.querySelector('#category-filters [data-category=temp]').getAttribute('aria-pressed')"), 'true');
  pass('capacity hover preserves the chart and selecting a segment syncs the legend, chips and results');

  await evaluate("document.querySelector('#clear-filters').click()");
  await waitFor("document.querySelector('#category-filters [aria-pressed=true]').dataset.category === ''", 'clear filters');
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /13,970 个文件/u);
  pass('clear filters restores the full table');
  const allVolumeTotals = await evaluate("document.querySelector('#totals').textContent");
  await evaluate("document.querySelector('#volumes [data-volume=\"C:\"]').click()");
  await waitFor("document.querySelector('#filter-volume').value === 'C:' && /筛选后/.test(document.querySelector('#result-count').textContent)", 'volume filter');
  assert.notEqual(await evaluate("document.querySelector('#totals').textContent"), allVolumeTotals);
  assert.equal(await evaluate("document.querySelector('#volumes [data-volume=\"C:\"]').getAttribute('aria-pressed')"), 'true');
  await evaluate("document.querySelector('#volumes [data-volume=\"\"]').click()");
  await waitFor("/13,970 个文件/.test(document.querySelector('#result-count').textContent)", 'all volumes');
  assert.equal(await evaluate("document.querySelector('#totals').textContent"), allVolumeTotals);
  pass('volume pills update totals and explorer results');

  await evaluate(
    "window.__staticVolumes = document.querySelector('#volumes .volume-pill'); window.__staticCategories = document.querySelector('#categories .capacity-chip')",
  );
  await evaluate("window.__sgDelay = 260");
  await evaluate(
    "document.querySelector('#filter-thread').value='thread_storage'; document.querySelector('#filter-thread').dispatchEvent(new Event('change'))",
  );
  await sleep(50);
  assert.equal(
    await evaluate("document.querySelector('#files-table').getAttribute('aria-busy')"),
    'true',
    'filter request should mark the table busy',
  );
  assert.equal(
    await evaluate("document.querySelectorAll('#files-table tbody tr').length"),
    50,
    'the last usable rows should remain while the filter request is in flight',
  );
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /正在更新/u);
  await waitFor("/筛选后/.test(document.querySelector('#result-count').textContent)", 'thread filter');
  await evaluate("window.__sgDelay = 0");
  assert.equal(await evaluate("document.querySelector('#files-table').getAttribute('aria-busy')"), 'false');
  assert.ok((await evaluate("document.querySelectorAll('#files-table tbody tr').length")) > 0);
  pass('filter keeps the last usable rows while loading');
  assert.equal(
    await evaluate("document.querySelector('#volumes .volume-pill') === window.__staticVolumes"),
    true,
    'thread filter must not rebuild volume controls',
  );
  assert.equal(
    await evaluate("document.querySelector('#categories .capacity-chip') === window.__staticCategories"),
    true,
    'thread filter must not rebuild the category legend',
  );
  pass('thread filter narrows the table without rebuilding static summary');

  await evaluate("document.querySelector('#clear-filters').click()");
  await waitFor("document.querySelector('#filter-thread').value === ''", 'clear thread filter');
  pass('clear filters resets the thread filter');

  const pageRequests = (await evaluate("window.__sgRequests || []"))
    .filter((request) => request.path === 'scan' && request.method === 'POST' && request.body?.query);
  assert.ok(pageRequests.length > 0);
  assert.ok(pageRequests.every((request) => request.body.query.summary === 'false'));

  await evaluate("document.querySelector('#file-search').value='worktrees'; document.querySelector('#file-search').dispatchEvent(new Event('input'))");
  await waitFor("/筛选后/.test(document.querySelector('#result-count').textContent)", 'search filter');
  assert.ok((await evaluate("document.querySelectorAll('#files-table tbody tr').length")) > 0);
  pass('search filters the table');

  await evaluate("document.querySelector('#clear-filters').click()");
  await waitFor("document.querySelector('#category-filters [aria-pressed=true]').dataset.category === ''", 'clear search');
  await evaluate("document.querySelector('#pager button:last-child').click()");
  await waitFor("/第 51–100 条/.test(document.querySelector('#pager').textContent)", 'second page');
  pass('pagination advances by offset');

  await evaluate("window.__sgNoWorktrees = true");
  await evaluate(
    "document.querySelector('.capacity-legend [data-category=worktree]').click()",
  );
  await waitFor("/工作树汇总不可用/.test(document.querySelector('#result-count').textContent)", 'worktree unavailable');
  assert.equal(await evaluate("document.querySelectorAll('.worktree-row').length"), 0);
  assert.match(await evaluate("document.querySelector('#files-table').textContent"), /没有返回完整的工作树汇总/u);
  await evaluate("window.__sgNoWorktrees = false");
  await evaluate(
    "Array.from(document.querySelectorAll('#view-switch button')).find(button => button.textContent.includes('按文件查看')).click()",
  );
  await waitFor("document.querySelector('#files-title').textContent === '文件'", 'worktree files fallback view');
  await evaluate(
    "Array.from(document.querySelectorAll('#view-switch button')).find(button => button.textContent.includes('按工作树汇总')).click()",
  );
  await waitFor("document.querySelector('#files-title').textContent === '工作树'", 'worktree summary');
  await waitFor("document.querySelectorAll('.worktree-row').length > 1", 'worktree rows');
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /个工作树/u);
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /文件数为各目录内路径数/u);
  assert.match(await evaluate("document.querySelector('.worktree-row .path-text').title"), /worktrees/u);
  assert.match(await evaluate("document.querySelector('#view-switch').textContent"), /按文件查看/u);
  await screenshot('worktree-summary.png');
  await evaluate("document.querySelector('.worktree-row').click()");
  await waitFor("/^工作树 · /.test(document.querySelector('#files-title').textContent)", 'worktree drill');
  await waitFor("document.querySelectorAll('#files-table tbody tr').length > 0", 'worktree files');
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /个文件/u);
  assert.match(await evaluate("document.querySelector('#result-count').textContent"), /当前工作树目录内/u);
  assert.ok(
    await evaluate("Array.from(document.querySelectorAll('.type-tag')).some(tag => tag.textContent === '磁盘映像')"),
    'a .img file must be labelled disk image, not image',
  );
  await screenshot('worktree-files.png');
  await evaluate(
    "Array.from(document.querySelectorAll('#view-switch button')).find(button => button.textContent.includes('返回工作树')).click()",
  );
  await waitFor("document.querySelector('#files-title').textContent === '工作树'", 'return to worktree summary');
  const requests = await evaluate("window.__sgRequests || []");
  assert.ok(requests.length > 0);
  assert.ok(requests.every((request) => !String(request.path).includes('?')), 'requests must not append a query to the GET path');
  assert.ok(
    requests.some((request) => request.method === 'POST' && request.body && request.body.query && request.body.query.view),
    'file/worktree pages must use POST query',
  );
  assert.equal(
    await evaluate("document.querySelector('.worktree-row .path-text').textContent === document.querySelector('.worktree-row .path-text').title"),
    true,
    'worktree path must be available in full',
  );
  pass('worktree summary drills into a directory and labels .img as disk image');

  await evaluate("document.querySelector('#clear-filters').click()");
  await waitFor("document.querySelector('#category-filters [aria-pressed=true]').dataset.category === ''", 'clear worktree view');
  await waitFor("document.querySelector('#files-title').textContent === '文件'", 'file view after worktrees');

  await evaluate("document.querySelector('#scan-btn').click()");
  await waitFor("document.querySelector('#progress .progress-card') !== null", 'scan progress');
  assert.ok(await evaluate("document.querySelector('#scan-btn').disabled"));
  assert.match(await evaluate("document.querySelector('#progress').textContent"), /已用/u);
  assert.match(await evaluate("document.querySelector('#progress').textContent"), /首次扫描|上次扫描|预计|\u4f30\u7b97/u);
  assert.ok(await evaluate("document.querySelector('.bar.is-indeterminate') !== null"));
  await screenshot('scan-progress.png');
  await waitFor("/扫描完成/.test(document.querySelector('#notice').textContent)", 'scan completion');
  assert.match(await evaluate("document.querySelector('#pager').textContent"), /13,970/u);
  pass('scan starts, shows progress and completes');

  await evaluate("document.querySelector('#scan-btn').click()");
  await waitFor("document.querySelector('#progress .progress-card') !== null", 'second scan progress');
  assert.match(await evaluate("document.querySelector('#progress').textContent"), /上次扫描|预计/u);
  await waitFor("/扫描完成/.test(document.querySelector('#notice').textContent)", 'second scan completion');
  pass('second scan uses the remembered duration for ETA');

  await evaluate("window.__sgSnapshotCommitFailed = true; document.querySelector('#scan-btn').click()");
  await waitFor("/本次刷新未能保存/.test(document.querySelector('#notice').textContent)", 'snapshot commit failure');
  assert.equal(await evaluate("document.querySelectorAll('#files-table tbody tr').length"), 50);
  await evaluate("window.__sgSnapshotCommitFailed = false; document.querySelector('#notice button').click()");
  await waitFor("/扫描完成/.test(document.querySelector('#notice').textContent)", 'retry after publication error');
  pass('failed publication keeps the displayed snapshot and offers a working retry');

  for (const theme of [
    { key: 'dark', mode: 'dark', canvas: '#151517', info: '#7aaaff', card: 'rgb(35, 35, 36)', subtle: 'rgb(27, 27, 28)' },
    { key: 'warm', mode: 'light', canvas: '#f5f1ea', info: '#a9624a', card: 'rgb(254, 250, 243)', subtle: 'rgb(242, 238, 231)' },
  ]) {
    await send('Page.navigate', { url: previewUrl + '?theme=' + theme.key });
    await waitFor(`document.documentElement.dataset.theme === '${theme.mode}' && document.querySelectorAll('.file-row').length === 50`, theme.key + ' theme');
    assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim()"), theme.canvas);
    assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--info').trim()"), theme.info);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.hero-card')).backgroundColor"), theme.card);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#governance-cards')).backgroundColor"), theme.subtle);
    assert.ok(await evaluate(noHorizontalOverflow));
    await screenshot('panorama-' + theme.key + '.png');
    if (theme.key === 'dark') {
      await openGovernance('policy');
      await waitFor("!document.querySelector('#worktree-policy-settings').hidden", 'dark policy');
      await screenshot('governance-dark.png');
    }
    pass(theme.key + ' Host palette keeps canvas, card and subtle surfaces resolved');
  }

  await send('Page.navigate', { url: previewUrl });
  await waitFor("document.querySelector('#data')?.hidden === false", 'responsive content');
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor("innerWidth === 375", 'narrow viewport');
  assert.ok(await evaluate(noHorizontalOverflow));
  await screenshot('panorama-narrow.png');
  await openGovernance('conversations');
  await waitFor("document.querySelector('#conversation-trash-items button')", 'narrow conversations');
  assert.ok(await evaluate(noHorizontalOverflow));
  assert.ok(await evaluate("document.querySelector('#governance-drawer').scrollWidth <= innerWidth"));
  await screenshot('governance-narrow.png');
  pass('375px dashboard and conversation drawer fit the viewport');

  assert.deepEqual(errors, []);
  pass('no runtime exceptions');
} finally {
  previewServer.close();
  previewServer.closeAllConnections?.();
  const waitForChrome = (ms) =>
    Promise.race([chromeExited.then(() => true), sleep(ms, false, { ref: false })]);
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ id: ++sequence, method: 'Browser.close' }));
    await waitForChrome(2000);
  }
  socket?.close();

  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    let killError;
    if (process.platform === 'win32') {
      killError = await new Promise((resolve) => {
        execFile('taskkill.exe', ['/pid', String(chrome.pid), '/t', '/f'], { timeout: 4000, windowsHide: true }, resolve);
      });
    } else {
      chrome.kill();
    }
    if (killError === null) {
      // taskkill confirmed the tree ended even if Node has yet to report the child's exit.
      chrome.unref();
    } else if (!(await waitForChrome(2000))) {
      chrome.unref();
      let stillRunning = true;
      try {
        process.kill(chrome.pid, 0);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        stillRunning = false;
      }
      if (stillRunning) throw new Error('Chrome did not exit after shutdown', { cause: killError });
    }
  }
}
