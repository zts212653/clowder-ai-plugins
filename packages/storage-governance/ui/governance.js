(function () {
  'use strict';
  var I = window.SGI18n;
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
    var archives = archiveCount ? countLabel(archiveCount.total, archiveCount.nextOffset) : I.t('conversations.readOnOpen');
    var trash = trashCountKnown ? countLabel(trashPage.rows.length, trashPage.nextOffset) : I.t('conversations.readOnOpen');
    summary.textContent = I.t('conversations.summary', archives, trash);
  }

  function countLabel(count, nextOffset) {
    return I.t('conversations.count', count, nextOffset !== null);
  }

  function conversationRow(thread, archived, project) {
    var title = thread.title || I.t('conversations.untitled');
    var action = I.t(archived ? 'conversation.action.unarchive' : 'conversation.action.restore');
    return R.el('li', { class: 'retention-row' }, [
      R.el('div', {}, [
        R.el('strong', { text: title }),
        R.el('p', { class: 'retention-path', text: project || I.t('conversations.noProject') }),
        archived ? null : R.el('small', { class: 'section-note', text: I.t('conversations.deletedAt', window.SGFormat.dateText(thread.deletedAt)) }),
      ]),
      R.el('button', { class: 'btn secondary', type: 'button', text: action,
        'aria-label': action + ' ' + title,
        onClick: function () { void changeConversation(thread.threadId, archived ? 'unarchive' : 'restore'); } }),
    ]);
  }

  function renderTrash() {
    var query = trashSearch.value.trim().toLowerCase();
    var projects = projectsByThread();
    var matches = trashPage.rows.flatMap(function (thread) {
      var project = thread.projectPath || projects.get(thread.threadId);
      var title = thread.title || I.t('conversations.untitled');
      if (query && !title.toLowerCase().includes(query) && !project?.toLowerCase().includes(query)) return [];
      return [conversationRow(thread, false, project)];
    });
    trashPage.list.replaceChildren(...matches);
    trashCount.textContent = countLabel(matches.length, trashPage.nextOffset);
    trashPage.status.textContent = matches.length ? '' : trashPage.nextOffset !== null
      ? I.t('trash.searching')
      : query ? I.t('trash.noMatch') : I.t('trash.empty');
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
          ? (archived ? I.t('conversations.noArchivePaging') : I.t('conversations.noTrashPaging'))
          : I.t('conversations.unsupported');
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
          ? I.t('archive.noMatch')
          : I.t('archive.empty');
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
      if (read === page.read) page.status.textContent = I.t('conversations.readFailed');
    } finally {
      if (read === page.read) page.more.disabled = false;
    }
  }

  async function changeConversation(threadId, intent) {
    try {
      var plan = await request('POST', 'conversation-lifecycle', { action: 'plan', threadId: threadId, intent: intent });
      if (!plan.planId) {
        notify('warn', plan.state === 'unavailable' ? I.t('conversations.unsupported') : I.t('conversations.planFailed'));
        return;
      }
      var impact = [];
      if (plan.transcript) impact.push(intent === 'trash' ? I.t('conversations.transcriptMoves') : I.t('conversations.transcriptRestores'));
      if (intent === 'trash' && plan.worktrees?.length) impact.push(I.t('conversations.worktreesStay', plan.worktrees.length));
      var question = I.t('conversations.confirm', I.label('conversation.action.', intent),
        plan.title || I.t('conversations.untitled'), impact.join(I.t('sentence.separator')));
      if (!await window.SGBridge.confirm(question)) return;
      var receipt = await request('POST', 'conversation-lifecycle', {
        action: 'apply', planId: plan.planId, operationId: plan.operationId || plan.planId, selectedIds: [],
      });
      if (receipt.state === 'applied') {
        notify('ok', I.label('conversation.receipt.', intent));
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
        notify('warn', I.label('conversation.error.', receipt.reason, I.t('conversations.changed')));
      }
    } catch {
      notify('danger', I.t('conversations.updateFailed'));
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
      archivePage.status.textContent = I.t('archive.filtering');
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
