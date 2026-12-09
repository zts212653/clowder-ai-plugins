(function () {
  'use strict';
  var R = window.SGRender;
  var request = window.SGBridge.request;
  var drawer = document.getElementById('governance-drawer');
  var tabButtons = [...drawer.querySelectorAll('[data-governance-panel]')];
  var archiveSearch = document.getElementById('conversation-archive-search');
  var trashSearch = document.getElementById('conversation-trash-search');
  var summary = document.getElementById('governance-conversations-summary');
  var activeTab = '';
  var trigger = null;
  var notify;
  var projectsByThread;
  var archiveFilters = {};
  var archiveCount = null;
  var trashCountKnown = false;
  var archivePage = {
    list: document.getElementById('conversation-archive-items'),
    status: document.getElementById('conversation-archive-status'),
    more: document.getElementById('conversation-archive-more'),
    read: 0, total: 0, nextOffset: null,
  };
  var trashPage = {
    list: document.getElementById('conversation-trash-items'),
    status: document.getElementById('conversation-trash-status'),
    more: document.getElementById('conversation-trash-more'),
    read: 0, rows: [], nextOffset: null,
  };
  var trashCount = document.getElementById('conversation-trash-count');

  function updateSummary() {
    var archives = archiveCount ? countLabel(archiveCount.total, archiveCount.nextOffset) : '进入后读取';
    var trash = trashCountKnown ? countLabel(trashPage.rows.length, trashPage.nextOffset) : '进入后读取';
    summary.textContent = '已归档 ' + archives + ' · 回收站 ' + trash;
  }

  function countLabel(count, nextOffset) {
    return count + (nextOffset === null ? ' 条' : '+ 条');
  }

  function conversationRow(thread, archived, project) {
    var title = thread.title || '未命名会话';
    return R.el('li', { class: 'retention-row' }, [
      R.el('div', {}, [
        R.el('strong', { text: title }),
        R.el('p', { class: 'retention-path', text: project || '项目归属未提供' }),
        archived ? null : R.el('small', { class: 'section-note', text: '删除时间 · ' + window.SGFormat.dateText(thread.deletedAt) }),
      ]),
      R.el('button', { class: 'btn secondary', type: 'button', text: archived ? '取消归档' : '恢复',
        'aria-label': (archived ? '取消归档' : '恢复') + ' ' + title,
        onClick: function () { void changeConversation(thread.threadId, archived ? 'unarchive' : 'restore'); } }),
    ]);
  }

  function renderTrash() {
    var query = trashSearch.value.trim().toLowerCase();
    var projects = projectsByThread();
    var matches = trashPage.rows.flatMap(function (thread) {
      var project = thread.projectPath || projects.get(thread.threadId);
      var title = thread.title || '未命名会话';
      if (query && !title.toLowerCase().includes(query) && !project?.toLowerCase().includes(query)) return [];
      return [conversationRow(thread, false, project)];
    });
    trashPage.list.replaceChildren(...matches);
    trashCount.textContent = countLabel(matches.length, trashPage.nextOffset);
    trashPage.status.textContent = matches.length ? '' : trashPage.nextOffset !== null
      ? '正在查找更多回收会话…'
      : query ? '没有符合搜索条件的回收会话。' : '会话回收站为空。';
  }

  async function readRetainedConversations(archived, offset = 0) {
    var page = archived ? archivePage : trashPage;
    var collection = archived ? 'archived' : 'trash';
    var read = ++page.read;
    var filters = archiveFilters;
    if (!offset) {
      page.nextOffset = null;
      page.more.hidden = true;
    }
    page.more.disabled = true;
    try {
      var response = await request('POST', 'conversation-lifecycle', {
        action: archived ? 'list-archived' : 'list-trash',
        ...(archived ? filters : {}),
        ...(offset ? { offset: offset } : {}),
      });
      if (read !== page.read) return;
      if (!Array.isArray(response[collection])) {
        page.status.textContent = response.reason === 'invalid-request' && (archived || offset)
          ? (archived ? '当前宿主尚未提供归档筛选或分页。' : '当前宿主尚未提供回收站分页。')
          : '当前宿主尚未提供此会话管理能力。';
        return;
      }
      var threads = response[collection];
      page.nextOffset = response.nextOffset ?? null;
      page.more.hidden = page.nextOffset === null;
      if (archived) {
        var rows = threads.map(function (thread) { return conversationRow(thread, true, thread.projectPath); });
        if (offset) page.list.append(...rows);
        else page.list.replaceChildren(...rows);
        page.total = offset + threads.length;
        if (!filters.query && !filters.project) archiveCount = { total: page.total, nextOffset: page.nextOffset };
        page.status.textContent = page.total ? '' : filters.query || filters.project
          ? '没有符合筛选条件的归档会话。'
          : '当前账号没有已归档会话。';
      } else {
        page.rows = offset ? page.rows.concat(threads) : threads;
        trashCountKnown = true;
        renderTrash();
      }
      updateSummary();
      if (!archived && activeTab === 'conversations' && trashSearch.value.trim() && page.nextOffset !== null) {
        await readRetainedConversations(false, page.nextOffset);
      }
    } catch {
      if (read === page.read) page.status.textContent = '暂时无法读取会话列表。';
    } finally {
      if (read === page.read) page.more.disabled = false;
    }
  }

  async function changeConversation(threadId, intent) {
    try {
      var plan = await request('POST', 'conversation-lifecycle', { action: 'plan', threadId: threadId, intent: intent });
      if (!plan.planId) {
        notify('warn', plan.state === 'unavailable' ? '当前宿主尚未提供此会话管理能力。' : '无法为此会话准备操作，请核对当前状态。');
        return;
      }
      var labels = { archive: '归档', unarchive: '取消归档', trash: '移至回收站', restore: '恢复' };
      var impact = plan.transcript ? intent === 'trash' ? '本次会同时移入宿主管理的执行记录。' : '本次会同时还原宿主管理的执行记录。' : '';
      if (intent === 'trash' && plan.worktrees?.length) impact += plan.worktrees.length + ' 个关联工位继续由工位隔离管理。';
      if (!await window.SGBridge.confirm(labels[intent] + '「' + (plan.title || '未命名会话') + '」？' + impact)) return;
      var receipt = await request('POST', 'conversation-lifecycle', {
        action: 'apply', planId: plan.planId, operationId: plan.operationId || plan.planId, selectedIds: [],
      });
      if (receipt.state === 'applied') {
        var receipts = { archive: '会话已归档。', unarchive: '会话已取消归档。', trash: '会话已移至回收站。', restore: '会话已恢复。' };
        notify('ok', receipts[intent]);
        var archiveChanged = intent === 'archive' || intent === 'unarchive';
        if (archiveChanged && archiveCount) {
          archiveCount.total = Math.max(0, archiveCount.total + (intent === 'archive' ? 1 : -1));
        }
        if (activeTab === 'conversations') {
          await readRetainedConversations(archiveChanged);
        } else if (!archiveChanged && trashCountKnown) {
          trashCountKnown = false;
        }
        updateSummary();
      } else {
        var errors = { 'restore-path-occupied': '原执行记录路径已被占用。请核对路径后再恢复。',
          'thread-working': '会话仍有运行中的任务。请等待完成后再试。' };
        notify('warn', errors[receipt.reason] || '会话状态已变化，请重新核对。');
      }
    } catch {
      notify('danger', '会话状态暂时无法更新。');
    }
  }

  function activate(tab) {
    if (activeTab === tab) return;
    activeTab = tab;
    tabButtons.forEach(function (button) {
      var selected = button.dataset.governancePanel === tab;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      document.getElementById('governance-panel-' + button.dataset.governancePanel).hidden = !selected;
      if (selected) button.focus({ preventScroll: true });
    });
    drawer.scrollTop = 0;
    if (tab === 'policy') {
      void window.SGRetention.loadPolicy();
    } else if (tab === 'isolation') {
      window.SGRetention.refresh();
    } else {
      void readRetainedConversations(true);
      void readRetainedConversations(false);
    }
  }

  function close(restoreFocus = true) {
    if (drawer.hidden) return;
    drawer.hidden = true;
    activeTab = '';
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
    trigger = null;
  }

  function bind(onNotice, beforeOpen, readProjects) {
    notify = onNotice;
    projectsByThread = readProjects;
    document.querySelectorAll('[data-governance-tab]').forEach(function (button) {
      button.addEventListener('click', function () {
        beforeOpen();
        trigger = button;
        drawer.hidden = false;
        activate(button.dataset.governanceTab);
      });
    });
    tabButtons.forEach(function (button, index) {
      button.addEventListener('click', function () { activate(button.dataset.governancePanel); });
      button.addEventListener('keydown', function (event) {
        var last = tabButtons.length - 1;
        var target = { ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1, Home: 0, End: last }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        activate(tabButtons[target].dataset.governancePanel);
      });
    });
    document.getElementById('governance-close').addEventListener('click', function () { close(); });
    document.getElementById('governance-scrim').addEventListener('click', function () { close(); });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !drawer.hidden && !document.querySelector('dialog[open]')) close();
    });
    window.SGBridge.bindFormAction(archiveSearch, function () {
      var fields = new FormData(archiveSearch);
      archiveFilters = Object.fromEntries([...fields].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      archivePage.list.replaceChildren();
      archivePage.status.textContent = '正在筛选归档会话…';
      void readRetainedConversations(true);
    });
    [archivePage, trashPage].forEach(function (page) {
      page.more.addEventListener('click', function () {
        if (page.nextOffset !== null) void readRetainedConversations(page === archivePage, page.nextOffset);
      });
    });
    trashSearch.addEventListener('input', function () {
      renderTrash();
      if (trashSearch.value.trim() && trashPage.nextOffset !== null && !trashPage.more.disabled) {
        void readRetainedConversations(false, trashPage.nextOffset);
      }
    });
  }

  window.SGGovernance = { bind: bind, changeConversation: changeConversation, close: close };
})();
