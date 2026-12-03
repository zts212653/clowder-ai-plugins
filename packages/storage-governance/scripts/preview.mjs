import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture } from './preview-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const html = await readFile(join(root, 'dist', 'page.html'), 'utf8');
const fixture = makeFixture('ready');
const data = { report: fixture.report, rows: fixture.rows, worktrees: fixture.report.worktrees };

const mock = `<script>
(function () {
  var data = ${JSON.stringify(data)};
  var params = new URLSearchParams(location.search);
  var mode = params.get('state') || 'ready';
  function selected(body) {
    return data.rows.filter(function (row) {
      if (body.volume && row.volume.toUpperCase() !== String(body.volume).toUpperCase()) return false;
      if (body.category && row.category !== body.category) return false;
      if (body.threadId && (row.threadIds || []).indexOf(body.threadId) < 0) return false;
      if (body.worktreePath && row.worktreePath !== body.worktreePath) return false;
      if (body.query) {
        var haystack = row.path.toLowerCase() + ' ' + (row.threadIds || []).join(' ').toLowerCase();
        if (haystack.indexOf(String(body.query).toLowerCase()) < 0) return false;
      }
      return true;
    });
  }
  function selectedWorktrees(query) {
    return data.worktrees.filter(function (worktree) {
      if (query.volume && String(worktree.volume).toUpperCase() !== String(query.volume).toUpperCase()) return false;
      if (query.threadId && (worktree.threadIds || []).indexOf(query.threadId) < 0) return false;
      if (query.query && worktree.path.toLowerCase().indexOf(String(query.query).toLowerCase()) < 0) return false;
      return true;
    });
  }
  function readyBody(query) {
    var offset = Number(query.offset || '0');
    var limit = Number(query.limit || '100');
    if (query.view === 'worktrees' && window.__sgNoWorktrees) {
      return { state: 'ready', scannedAt: data.report.scannedAt, view: 'worktrees', total: 0, files: [] };
    }
    var body = {
      volume: query.volume || '',
      category: query.category || '',
      threadId: query.threadId || '',
      query: query.query || '',
      worktreePath: query.worktreePath || '',
    };
    var rows = query.view === 'worktrees' ? selectedWorktrees(query) : selected(body);
    return Object.assign({}, data.report, {
      ...(query.view === 'worktrees' ? { worktrees: rows.slice(offset, offset + limit) } : { files: rows.slice(offset, offset + limit) }),
      total: rows.length,
      nextOffset: offset + limit < rows.length ? offset + limit : null,
    });
  }
  function queryFromUrl(url) {
    return {
      offset: url.searchParams.get('offset') || '0',
      limit: url.searchParams.get('limit') || '50',
      volume: url.searchParams.get('volume') || '',
      category: url.searchParams.get('category') || '',
      threadId: url.searchParams.get('threadId') || '',
      query: url.searchParams.get('query') || '',
    };
  }
  window.addEventListener('message', async function (event) {
    if (event.source !== window) return;
    var message = event.data;
    if (!message || message.channel !== 'clowder-plugin-ui/v1' || !message.request) return;
    // A top-level preview receives its own outbound message; keep the page's bridge listener from resolving it.
    event.stopImmediatePropagation();
    var method = String(message.request.method || 'GET').toUpperCase();
    var path = String(message.request.path || 'scan');
    window.__sgRequests = window.__sgRequests || [];
    window.__sgRequests.push({ method: method, path: path, body: message.request.body || null });
    if (window.__sgDelay) await new Promise((resolve) => setTimeout(resolve, window.__sgDelay));
    var url = new URL(path, 'http://preview.local/');
    var body = message.request.body && message.request.body.query;
    var reply;
    if (url.pathname === '/retention' || url.pathname === '/worktree-policy') {
      if(mode==='unavailable') reply={state:'unavailable'};
      else {
        window.__sgQuarantine ||= ['第一工位','第二工位'].map(function (name,index) {
          return {id:'00000000-0000-4000-8000-00000000000'+index,name:name,
            originalPath:'fixture/worktrees/'+name,quarantinedAt:'2020-01-01T00:00:00Z',purgeAfter:'2020-01-15T00:00:00Z'};
        });
        var command=message.request.body;
        if(method==='GET') reply={items:window.__sgQuarantine.slice()};
        else if(command.action==='policy') reply={value:{retain:15,automatic:false,promptManual:true},revision:null};
        else if(command.action==='save-policy') reply={value:command.value,revision:1};
        else if(command.action==='preview') reply={retain:command.retain,projects:[{projectPath:'合成项目',decisions:[
          {path:'fixture/fresh',name:'活跃工位',decision:'keep',reason:'recently-active',activitySource:'worktree-file',lastActivityAt:Date.now()},
          {path:'fixture/idle',name:'已合入工位',decision:command.retain>0?'keep':'isolate',
            reason:command.retain>0?'retained-by-count':'merged-idle',isolationId:'fixture-isolate'},
        ]}]};
        else if(command.action==='isolate' && command.itemId==='fixture-isolate' &&
            command.confirmItemId===command.itemId) reply={state:'isolated'};
        else if(!window.__sgQuarantine.some(function(row){return row.id===command.id;}) ||
            (command.action==='purge' && command.confirmItemId!==command.id)) reply={reason:'confirm-item'};
        else {
          window.__sgQuarantine=window.__sgQuarantine.filter(function(row){return row.id!==command.id;});
          reply={state:command.action==='restore'?'restored':'purged'};
        }
      }
    } else if (url.pathname === '/conversation-lifecycle') {
      var command=message.request.body;
      window.__sgArchived ??= [{threadId:'archived-thread',title:'归档验收会话'}];
      window.__sgTrash ??= [{threadId:'trashed-thread',title:'回收站验收会话'}];
      if (command.action === 'list-archived') {
        var matches = window.__sgArchived.filter(function (row) {
          return row.title.includes(command.query || '') && (row.projectPath || '').includes(command.project || '');
        });
        var start = command.offset || 0;
        var end = start + 50;
        reply = { archived: matches.slice(start, end), nextOffset: end < matches.length ? end : null };
      }
      else if (command.action === 'list-trash') {
        var start = command.offset || 0;
        var end = start + 50;
        reply = { trash: window.__sgTrash.slice(start, end), nextOffset: end < window.__sgTrash.length ? end : null };
      }
      else if (command.action === 'plan' && command.intent === 'unarchive')
        reply = {planId:'fixture-plan',title:window.__sgArchived[0].title};
      else if (command.action === 'plan' && command.intent === 'restore') {
        var item = window.__sgTrash.find((row) => row.threadId === command.threadId);
        window.__sgTrashRestore = item?.threadId;
        reply = item ? {planId:'fixture-restore',title:item.title,transcript:true} : {reason:'thread-unavailable'};
      }
      else if (command.action === 'apply' && command.operationId === command.planId) {
        reply = {state:'applied'};
        if (command.planId === 'fixture-restore') {
          if (window.__sgRestoreConflict) reply = {reason:'restore-path-occupied'};
          else window.__sgTrash = window.__sgTrash.filter((row) => row.threadId !== window.__sgTrashRestore);
        } else window.__sgArchived = [];
      } else reply = {reason:'invalid-request'};
    } else if (url.pathname === '/overview' &&
        (mode === 'ready' || mode === 'cached' || mode === 'refreshing' || mode === 'partial')) {
      var summary = Object.assign({}, data.report);
      delete summary.files;
      delete summary.worktrees;
      var job = window.__sgSnapshotCommitFailed ? { state: 'error', error: 'snapshot-commit-failed' }
        : mode === 'refreshing' ? { state: 'running', startedAt: Date.now() }
        : mode === 'partial' ? { state: 'error', error: 'scan-incomplete' }
        : { state: 'ready' };
      reply = Object.assign(summary, { detailsAvailable: mode !== 'cached', job: job });
    } else if (method === 'POST' && body && (mode === 'refreshing' || mode === 'partial')) reply = readyBody(body);
    else if (mode === 'empty') reply = { state: 'idle' };
    else if (mode === 'unavailable') reply = { state: 'error', error: 'host-capability-unavailable' };
    else if (mode === 'error') reply = { state: 'error', error: 'scan-failed' };
    else if (mode === 'scanning') reply = { state: 'running' };
    else if (method === 'POST' && body) reply = readyBody(body);
    else if (method === 'POST') reply = { state: 'running' };
    else reply = readyBody(queryFromUrl(url));
    parent.postMessage(
      {
        channel: 'clowder-plugin-ui/v1',
        nonce: window.name,
        requestId: message.requestId,
        result: { status: 200, body: reply },
      },
      '*',
    );
  });
})();
</script>`;

const index = html.indexOf('<script>');
if (index < 0) throw new Error('page.html has no inline scripts');
const preview = html.slice(0, index) + mock + html.slice(index) + `<script>
if (new URLSearchParams(location.search).get('open') === '1') {
  setTimeout(function () {
    document.querySelectorAll('details').forEach(function (node) { node.open = true; });
  }, 800);
}
</script>`;
await mkdir(join(root, 'test-output'), { recursive: true });
const target = join(root, 'test-output', 'preview.html');
await writeFile(target, preview);
console.log(target);
