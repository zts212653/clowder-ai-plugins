/* Task board plugin panel. Vanilla, self-contained, read-only. */
(() => {
  'use strict';


  const selector = '[data-task-kanban-board]';
  const stateKey = 'clowder:task-kanban:view:1';
  const STATUSES = ['todo', 'doing', 'blocked', 'done'];
  const STATUS_ORDER = ['blocked', 'doing', 'todo', 'done'];
  const PAGE_SIZE = 16;
  const LIST_PAGE = 50;
  const RECENT = 7 * 24 * 60 * 60 * 1000;
  const scrollPositions = {};
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(stateKey) || 'null');
  } catch {
    saved = null;
  }
  let root;
  let projection;
  let lastProjection;
  let language = 'zh';
  let pending = false;
  let statusError = false;
  let lastAttempt = 0;

  const COPY = {
    zh: {
      title: '任务看板',
      narrow: '空间较窄，已切换到列表。',
      viewBoard: '看板可横向滚动。',
      useBoard: '仍要看板',
      useList: '返回列表',
      showHistory: '查看更早的任务',
      hideHistory: '只看最近 7 天',
      kindWork: '任务',
      wideBoard: '看板',
      wideList: '列表',
      searchPlaceholder: '搜索任务、负责人或对话',
      searchLabel: '搜索任务',
      refresh: '刷新',
      filterScope: '范围',
      filterProject: '项目',
      filterOwner: '负责人',
      filterFeature: '特性',
      filterKind: '类型',
      allScope: '全部对话',
      currentThread: '本对话',
      allProject: '全部项目',
      allOwner: '全部负责人',
      allFeature: '全部特性',
      allKind: '全部类型',
      all: '全部',
      tabStatus: '按状态筛选',
      laneTodo: '待办',
      laneDoing: '进行中',
      laneBlocked: '阻塞',
      laneDone: '已结束',
      laneEmpty: '暂无任务',
      count: '{0} 颗毛线球',
      filteredCount: '{0} / {1} 颗毛线球',
      blockedCount: '{0} 颗被阻塞',
      longest: '最久 {0} 天未更新',
      expand: '展开',
      collapse: '收起',
      doneSummary: '最近结束的 {0} 颗',
      more: '显示更多（{0}）',
      listMore: '显示更多（{0}）',
      openSource: '打开来源会话',
      untitledTask: '未命名任务',
      untitledThread: '对话不可用',
      unassigned: '未分配',
      unclassified: '未分类',
      noBlocker: '到原对话查看详情',
      unavailableThread: '原对话不可用',
      outcomeCompleted: '已完成',
      outcomeCancelled: '已取消',
      outcomeAbandoned: '已放弃',
      kindPr: 'PR 跟踪',
      kindIssue: 'Issue 跟踪',
      loading: '正在读取任务…',
      reading: '正在读取…',
      refreshing: '刷新中…',
      updated: '上次更新 · {0}',
      justNow: '刚刚',
      minutesAgo: '{0} 分钟前',
      hoursAgo: '{0} 小时前',
      daysAgo: '{0} 天前',
      daysStale: '{0} 天没动',
      timeUnknown: '时间未知',
      emptyTitle: '还没有毛线球。',
      emptyBody: '毛线球长在对话里。在对话里建一颗，再回来刷新。',
      emptyScopeTitle: '这条对话还没有毛线球。',
      emptyScopeBody: '切到全部对话看看，或在这条对话里建一颗。',
      viewAll: '看全部对话',
      emptyFilteredTitle: '没有符合筛选的毛线球。',
      emptyFilteredBody: '换个条件，或清除筛选。',
      clearFilters: '清除筛选',
      errorTitle: '任务暂时不可读。',
      stale: '刷新失败，以下是上次读到的，可能不是现在。',
      retry: '重试',
      announce: '{0} 颗任务，{1} 颗被阻塞。',
    },
    en: {
      title: 'Task board',
      narrow: 'Showing a list in this narrow space.',
      viewBoard: 'Scroll sideways to see all columns.',
      useBoard: 'Show board',
      useList: 'Back to list',
      showHistory: 'Show older tasks',
      hideHistory: 'Last 7 days only',
      kindWork: 'Task',
      wideBoard: 'Board',
      wideList: 'List',
      searchPlaceholder: 'Search tasks, owners or conversations',
      searchLabel: 'Search tasks',
      refresh: 'Refresh',
      filterScope: 'Scope',
      filterProject: 'Project',
      filterOwner: 'Owner',
      filterFeature: 'Feature',
      filterKind: 'Type',
      allScope: 'All conversations',
      currentThread: 'This conversation',
      allProject: 'All projects',
      allOwner: 'All owners',
      allFeature: 'All features',
      allKind: 'All types',
      all: 'All',
      tabStatus: 'Filter by status',
      laneTodo: 'To do',
      laneDoing: 'In progress',
      laneBlocked: 'Blocked',
      laneDone: 'Ended',
      laneEmpty: 'No tasks',
      count: '{0} tasks',
      filteredCount: '{0} / {1} tasks',
      blockedCount: '{0} blocked',
      longest: 'Oldest update {0}d ago',
      expand: 'Show',
      collapse: 'Hide',
      doneSummary: '{0} recently ended',
      more: 'Show {0} more',
      listMore: 'Show {0} more',
      openSource: 'Open source conversation',
      untitledTask: 'Untitled task',
      untitledThread: 'Conversation unavailable',
      unassigned: 'Unassigned',
      unclassified: 'Unclassified',
      noBlocker: 'See the original conversation for details',
      unavailableThread: 'Original conversation unavailable',
      outcomeCompleted: 'Done',
      outcomeCancelled: 'Cancelled',
      outcomeAbandoned: 'Abandoned',
      kindPr: 'PR tracking',
      kindIssue: 'Issue tracking',
      loading: 'Reading tasks…',
      reading: 'Reading…',
      refreshing: 'Refreshing…',
      updated: 'Updated {0}',
      justNow: 'just now',
      minutesAgo: '{0} min ago',
      hoursAgo: '{0} h ago',
      daysAgo: '{0} d ago',
      daysStale: 'No movement for {0}d',
      timeUnknown: 'Time unknown',
      emptyTitle: 'No tasks yet.',
      emptyBody: 'Tasks live in conversations. Create one in a conversation, then refresh.',
      emptyScopeTitle: 'This conversation has no tasks yet.',
      emptyScopeBody: 'Switch to all conversations, or create one here.',
      viewAll: 'View all conversations',
      emptyFilteredTitle: 'No tasks match these filters.',
      emptyFilteredBody: 'Change the filters, or clear them.',
      clearFilters: 'Clear filters',
      errorTitle: 'Tasks are temporarily unavailable.',
      stale: 'Refresh failed. This is the last read and may be out of date.',
      retry: 'Retry',
      announce: '{0} tasks, {1} blocked.',
    },
  };

  function t(key, ...args) {
    const value = (COPY[language] && COPY[language][key]) || COPY.zh[key] || key;
    return String(value).replace(/\{(\d+)\}/g, (_, index) => (args[Number(index)] == null ? '' : String(args[Number(index)])));
  }
  function countText(n) {
    return language === 'en' ? `${n} ${n === 1 ? 'task' : 'tasks'}` : `${n} 颗毛线球`;
  }
  function filteredCountText(n, total) {
    return language === 'en' ? `${n} / ${total} tasks` : `${n} / ${total} 颗毛线球`;
  }
  function joinParts(parts) {
    return parts.filter(Boolean).join(language === 'en' ? ', ' : '，');
  }

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) {
    return value == null ? '' : String(value).replace(/[&<>"']/g, (c) => ESC[c]);
  }

  function icon(name, size = 14) {
    const paths = {
      search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/>',
      refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
      chat: '<path d="M21 11.5a8.4 8.4 0 0 1-8.4 8.4 9.4 9.4 0 0 1-3.8-.8L3 21l1.9-4.3A8.4 8.4 0 1 1 21 11.5z"/>',
      chevron: '<path d="m6 9 6 6 6-6"/>',
      alert: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
      pr: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M8.5 6H15a3 3 0 0 1 3 3v6.5"/>',
      issue: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/>',
    };
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
  }

  // ---------- state ----------
  const state = {
    items: [],
    asOf: 0,
    currentThreadId: '',
    load: 'loading',
    stale: false,
    search: '',
    scope: '',
    project: '',
    owner: '',
    feature: '',
    kind: '',
    status: '',
    doneOpen: false,
    showHistory: false,
    forceBoard: false,
    preferList: false,
    limits: { todo: PAGE_SIZE, doing: PAGE_SIZE, blocked: PAGE_SIZE, done: PAGE_SIZE },
    listLimit: LIST_PAGE,
    now: Date.now(),
    filterFingerprint: '',
  };

  const savedView = saved?.view;
  for (const key of ['search', 'scope', 'project', 'owner', 'feature', 'kind', 'status', 'doneOpen', 'showHistory', 'forceBoard', 'preferList']) {
    if (typeof savedView?.[key] === typeof state[key]) state[key] = savedView[key];
  }
  for (const key of [...STATUSES, 'list']) {
    if (Number.isFinite(saved?.scrollPositions?.[key])) scrollPositions[key] = saved.scrollPositions[key];
  }

  function remember() {
    const { search, scope, project, owner, feature, kind, status, doneOpen, showHistory, forceBoard, preferList } = state;
    sessionStorage.setItem(stateKey, JSON.stringify({
      view: { search, scope, project, owner, feature, kind, status, doneOpen, showHistory, forceBoard, preferList },
      scrollPositions,
    }));
  }

  function syncView() {
    const live = document.querySelector(selector);
    if (!live || !projection) return;
    const { board, load, threadId, busy, locale } = projection;
    const remount = root !== live || !live.firstElementChild || language !== locale;
    if (lastProjection && !remount && lastProjection.board === board && lastProjection.load === load &&
        lastProjection.busy === busy && lastProjection.threadId === threadId) return;
    language = locale;
    root = live;
    pending = busy;
    statusError = load === 'error';
    if (board !== lastProjection?.board || !lastProjection) {
      state.items = board?.items ?? [];
      state.asOf = board?.asOf ?? 0;
    }
    state.currentThreadId = threadId;
    state.now = Date.now();
    state.stale = !!board && statusError;
    state.load = board ? busy ? 'refreshing' : 'ready' : statusError ? 'error' : 'loading';
    lastProjection = projection;
    if (remount) mount();
    renderAll();
    if (!pending) announce();
  }

  PDL_COMPONENTS['plugin:local.task-kanban/board'] = function (props, scope, vm) {
    const current = pv(props.currentThread, scope, vm);
    projection = {
      board: pv(props.board, scope, vm),
      load: pv(props.load, scope, vm),
      busy: pv(props.pending, scope, vm),
      threadId: current?.threadId || current?.id || '',
      locale: document.documentElement.lang.startsWith('en') ? 'en' : 'zh',
    };
    return '<div class="tb-root" data-task-kanban-board data-island="local.task-kanban/board"></div>';
  };
  onRender(syncView);
  treeMatch(selector, syncView);

  function refreshBoard() {
    if (!root?.isConnected || !root.getClientRects().length || pending || state.load === 'loading') return;
    root.querySelector('#tb-refresh').click();
  }

  function refreshAfterFocus() {
    if (document.visibilityState === 'visible' && Date.now() - Math.max(lastAttempt, state.asOf) >= 15000) refreshBoard();
  }

  document.addEventListener('visibilitychange', refreshAfterFocus);
  window.addEventListener('focus', refreshAfterFocus);
  window.setInterval(() => {
    if (!root?.isConnected || document.visibilityState !== 'visible') return;
    state.now = Date.now();
    tickTimes();
    updateFreshness();
    if (state.now - Math.max(lastAttempt, state.asOf) >= 60000) refreshBoard();
  }, 15000);

  // ---------- derived ----------
  function projectLabel(path) {
    if (!path || path === 'default') return t('unclassified');
    const clean = path.replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || t('unclassified');
  }
  function ownerLabel(item) {
    return item.ownerName || item.ownerCatId || t('unassigned');
  }
  function ownerKey(item) {
    return item.ownerCatId || '__unassigned';
  }
  function threadLabel(item) {
    return item.sourcePath ? item.threadTitle || t('untitledThread') : t('unavailableThread');
  }
  function laneLabel(status) {
    return t({ todo: 'laneTodo', doing: 'laneDoing', blocked: 'laneBlocked', done: 'laneDone' }[status] || 'laneTodo');
  }
  function outcomeLabel(item) {
    if (item.status !== 'done') return '';
    if (item.endState === 'cancelled') return t('outcomeCancelled');
    if (item.endState === 'abandoned') return t('outcomeAbandoned');
    return t('outcomeCompleted');
  }
  function ownerColor(id) {
    let hash = 0;
    for (const char of id) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    return `c${hash % 6}`;
  }
  function ownerInitial(name) {
    const chars = Array.from(String(name || '').trim().replace(/^@/, ''));
    return chars[0] ? chars[0].toUpperCase() : '?';
  }
  function dateTitle(ts) {
    if (!ts) return '';
    const date = new Date(ts);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(language === 'en' ? 'en-US' : 'zh-CN');
  }
  function ago(ts) {
    if (!ts) return t('timeUnknown');
    const diff = Math.max(0, state.now - ts);
    if (diff < 60_000) return t('justNow');
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 60) return t('minutesAgo', minutes);
    const hours = Math.floor(diff / 3_600_000);
    if (hours < 24) return t('hoursAgo', hours);
    return t('daysAgo', Math.floor(diff / 86_400_000));
  }
  function timeLabel(item) {
    if (!item.updatedAt) return t('timeUnknown');
    const days = Math.floor((state.now - item.updatedAt) / 86_400_000);
    if ((item.status === 'doing' || item.status === 'blocked') && days >= 3) return t('daysStale', days);
    return ago(item.updatedAt);
  }
  function oldestBlockedDays(rows) {
    const times = rows.map((row) => row.updatedAt).filter(Boolean);
    if (!times.length) return 0;
    const days = Math.floor((state.now - Math.min(...times)) / 86_400_000);
    return days >= 1 ? days : 0;
  }
  function sortLane(status, rows) {
    const byUnknownTime = (a, b) => {
      if (!a.updatedAt && !b.updatedAt) return 0;
      if (!a.updatedAt) return 1;
      if (!b.updatedAt) return -1;
      return 0;
    };
    const copy = rows.slice();
    if (status === 'blocked') {
      return copy.sort(
        (a, b) => byUnknownTime(a, b) || a.updatedAt - b.updatedAt || a.id.localeCompare(b.id),
      );
    }
    if (status === 'todo') {
      return copy.sort(
        (a, b) =>
          Number(!!a.ownerCatId) - Number(!!b.ownerCatId) ||
          (b.createdAt || 0) - (a.createdAt || 0) ||
          (b.updatedAt || 0) - (a.updatedAt || 0) ||
          a.id.localeCompare(b.id),
      );
    }
    return copy.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
  }
  function getScoped() {
    if (state.scope === 'thread' && state.currentThreadId) {
      return state.items.filter((item) => item.threadId === state.currentThreadId);
    }
    return state.items;
  }
  function getBase() {
    const query = state.search.trim().toLocaleLowerCase();
    return getScoped().filter((item) => {
      if (state.project && (item.projectPath || '__default') !== state.project) return false;
      if (state.owner && ownerKey(item) !== state.owner) return false;
      if (state.feature && item.featureId !== state.feature) return false;
      if (state.kind && item.kind !== state.kind) return false;
      if (!query) return true;
      return [
        item.title,
        item.note,
        item.blockerReason,
        item.threadTitle,
        ownerLabel(item),
        projectLabel(item.projectPath),
        item.featureId,
      ].some((value) => value && value.toLocaleLowerCase().includes(query));
    });
  }
  function hasQueryFilters() {
    return !!(state.search.trim() || state.project || state.owner || state.feature || state.kind);
  }
  function hasAnyFilter() {
    return hasQueryFilters() || !!state.scope;
  }
  function resetLimits() {
    state.limits = { todo: PAGE_SIZE, doing: PAGE_SIZE, blocked: PAGE_SIZE, done: PAGE_SIZE };
    state.listLimit = LIST_PAGE;
  }

  // ---------- view ----------
  function mount() {
    root.innerHTML = `
      <div class="tb-app">
        <h1 class="tb-title">${esc(t('title'))}</h1>
        <div class="tb-toolbar">
          <div class="tb-topline">
            <label class="tb-search">
              ${icon('search')}
              <input id="tb-search" type="search" autocomplete="off" spellcheck="false"
                placeholder="${esc(t('searchPlaceholder'))}" aria-label="${esc(t('searchLabel'))}">
              <span class="tb-kbd" aria-hidden="true">/</span>
            </label>
            <button class="tb-icon-btn" id="tb-refresh" ${actAttrs('plugin', { plugin: 'local.task-kanban', request: 'refresh' })}
              title="${esc(t('refresh'))}" aria-label="${esc(t('refresh'))}">${icon('refresh')}</button>
          </div>
          <div class="tb-filters" id="tb-filters" hidden></div>
        </div>
        <div class="tb-statusline" id="tb-statusline"></div>
        <div class="tb-notice" id="tb-notice" hidden role="status"></div>
        <div class="tb-results" id="tb-results"></div>
        <div class="tb-sr" id="tb-live" aria-live="polite"></div>
      </div>`;

    root.querySelector('#tb-search').value = state.search;
    root.onclick = onClick;
    root.onchange = onChange;
    root.oninput = onInput;
    root.onkeydown = onKeyDown;
    if (!root.dataset.scrollBound) {
      root.dataset.scrollBound = 'true';
      root.addEventListener('scroll', (event) => {
        if (!event.target.matches('.tb-lane-body, .tb-rows')) return;
        const lane = event.target.closest('[data-lane]')?.dataset.lane;
        scrollPositions[lane || 'list'] = event.target.scrollTop;
      }, true);
    }
  }

  function updateFilters() {
    const items = state.items;
    const unique = (pairs) => {
      const map = new Map();
      pairs.forEach(([value, label]) => {
        if (!map.has(value)) map.set(value, label);
      });
      return [...map.entries()];
    };
    const projects = unique(items.map((item) => [item.projectPath || '__default', projectLabel(item.projectPath)]));
    const owners = unique(items.map((item) => [ownerKey(item), ownerLabel(item)]));
    const features = unique(items.filter((item) => item.featureId).map((item) => [item.featureId, item.featureId]));
    const kindLabels = { work: 'kindWork', pr_tracking: 'kindPr', issue_tracking: 'kindIssue' };
    const kinds = unique(items.map((item) => [item.kind, t(kindLabels[item.kind])]));
    const opts = {
      scope: state.currentThreadId ? [['', t('allScope')], ['thread', t('currentThread')]] : [],
      project: projects.length > 1 ? [['', t('allProject')], ...projects] : [],
      owner: owners.length > 1 ? [['', t('allOwner')], ...owners] : [],
      feature: features.length > 1 ? [['', t('allFeature')], ...features] : [],
      kind: kinds.length > 1 ? [['', t('allKind')], ...kinds] : [],
    };
    for (const [key, options] of Object.entries(opts)) {
      if (state[key] && !options.some(([value]) => value === state[key])) state[key] = '';
    }
    const fingerprint = JSON.stringify(opts);
    const filters = root.querySelector('#tb-filters');
    if (!filters) return;
    if (fingerprint === state.filterFingerprint) {
      for (const [key, options] of Object.entries(opts)) {
        const select = filters.querySelector(`[data-filter="${key}"]`);
        if (select) select.value = state[key];
      }
      filters.hidden = !Object.values(opts).some((options) => options.length);
      return;
    }
    state.filterFingerprint = fingerprint;
    const labels = {
      scope: t('filterScope'),
      project: t('filterProject'),
      owner: t('filterOwner'),
      feature: t('filterFeature'),
      kind: t('filterKind'),
    };
    const active = document.activeElement;
    const focused = active && active.matches && active.matches('[data-filter]') ? active.dataset.filter : '';
    filters.innerHTML = Object.entries(opts)
      .filter(([, options]) => options.length)
      .map(
        ([key, options]) =>
          `<select class="tb-select" data-filter="${key}" aria-label="${esc(labels[key])}">${options
            .map(
              ([value, label]) =>
                `<option value="${esc(value)}"${state[key] === value ? ' selected' : ''}>${esc(label)}</option>`,
            )
            .join('')}</select>`,
      )
      .join('');
    filters.hidden = !Object.values(opts).some((options) => options.length);
    if (focused) {
      requestAnimationFrame(() => {
        const next = filters.querySelector(`[data-filter="${focused}"]`);
        if (next) next.focus();
      });
    }
  }

  function updateRefreshButton() {
    const button = root.querySelector('#tb-refresh');
    if (!button) return;
    button.disabled = pending || state.load === 'loading';
    button.setAttribute('aria-busy', String(pending || state.load === 'loading'));
  }

  function renderStatusLine() {
    const el = root.querySelector('#tb-statusline');
    if (!el) return;
    if (!state.items.length) {
      if (state.load === 'loading') {
        el.innerHTML = `<span>${esc(t('reading'))}</span>`;
      } else if (state.load === 'error') {
        el.innerHTML = '';
      } else {
        el.innerHTML = `<span><strong>${esc(countText(0))}</strong></span>`;
      }
      return;
    }
    const scoped = getScoped();
    const base = getBase();
    const blocked = base.filter((item) => item.status === 'blocked');
    const longest = oldestBlockedDays(blocked);
    const filtered = hasAnyFilter() && base.length !== scoped.length;
    const count = filtered ? filteredCountText(base.length, scoped.length) : countText(base.length);
    const parts = [`<span><strong>${esc(count)}</strong></span>`];
    if (blocked.length) {
      parts.push(
        `<span class="tb-sep">·</span><span class="tb-blocked-note"><span class="tb-dot blocked" aria-hidden="true"></span>${esc(t('blockedCount', blocked.length))}${longest ? ` <span class="tb-sep">·</span> ${esc(t('longest', longest))}` : ''}</span>`,
      );
    }
    if (hasAnyFilter()) {
      parts.push(`<button class="tb-clear" data-clear>${esc(t('clearFilters'))}</button>`);
    }
    const freshness =
      state.load === 'refreshing'
        ? t('refreshing')
        : state.asOf
          ? `<span data-asof>${esc(t('updated', ago(state.asOf)))}</span>`
          : '';
    if (freshness) parts.push(`<span class="tb-freshness">${freshness}</span>`);
    el.innerHTML = parts.join(' ');
  }

  function updateFreshness() {
    const el = root.querySelector('#tb-statusline [data-asof]');
    if (el && state.asOf) el.textContent = t('updated', ago(state.asOf));
  }

  function renderNotice() {
    const el = root.querySelector('#tb-notice');
    el.hidden = !state.stale;
    el.innerHTML = state.stale ? '<span>' + esc(t('stale')) + '</span><button class="tb-retry" data-retry>' + esc(t('retry')) + '</button>' : '';
  }

  function announce() {
    const live = root.querySelector('#tb-live');
    if (!live || !state.items.length) return;
    const base = getBase();
    const blocked = base.filter((item) => item.status === 'blocked').length;
    live.textContent = t('announce', base.length, blocked);
  }

  function renderResults() {
    const el = root.querySelector('#tb-results');
    if (!el) return;
    if (!state.items.length) {
      if (state.load === 'loading') {
        el.innerHTML = renderSkeleton();
      } else if (state.load === 'error') {
        el.innerHTML = renderError();
      } else {
        el.innerHTML = renderEmpty('global');
      }
      return;
    }
    const scoped = getScoped();
    if (!scoped.length && state.scope === 'thread') {
      el.innerHTML = renderEmpty('scope');
      return;
    }
    const base = getBase();
    let html = '';
    if (!base.length) {
      html += `<div class="tb-no-results"><span>${esc(t('emptyFilteredTitle'))} ${esc(t('emptyFilteredBody'))}</span><button class="tb-clear" data-clear>${esc(t('clearFilters'))}</button></div>`;
    }
    html += `<div class="tb-wide-view" role="group" aria-label="${esc(t('title'))}">
      <button class="tb-tab" data-wide-view="board" aria-pressed="${!state.preferList}">${esc(t('wideBoard'))}</button>
      <button class="tb-tab" data-wide-view="list" aria-pressed="${state.preferList}">${esc(t('wideList'))}</button>
    </div>`;
    html += '<div class="tb-narrow-tools"><span>' + esc(t(state.forceBoard ? 'viewBoard' : 'narrow')) + '</span><button class="tb-clear" data-view-mode>' + esc(t(state.forceBoard ? 'useList' : 'useBoard')) + '</button></div>';
    html += `<div class="tb-board" aria-label="${esc(t('title'))}">${renderBoard(base)}</div>`;
    html += `<div class="tb-list">${renderList(base)}</div>`;
    root.classList.toggle('is-forced-board', state.forceBoard);
    root.classList.toggle('is-list', state.preferList);
    el.innerHTML = html;
    el.querySelectorAll('.tb-lane-body, .tb-rows').forEach((area) => {
      const lane = area.closest('[data-lane]')?.dataset.lane;
      area.scrollTop = scrollPositions[lane || 'list'] || 0;
    });
  }

  function renderBoard(base) {
    return STATUSES.map((lane) => {
      const allRows = sortLane(lane, base.filter((item) => item.status === lane));
      const older = lane === 'done' && allRows.some((item) => state.now - item.updatedAt > RECENT);
      const rows = older && !state.showHistory && !hasQueryFilters()
        ? allRows.filter((item) => state.now - item.updatedAt <= RECENT) : allRows;
      const limit = state.limits[lane] || PAGE_SIZE;
      const forcedOpen = lane === 'done' && hasQueryFilters();
      const open = lane === 'done' ? state.doneOpen || forcedOpen : true;
      const collapsed = lane === 'done' && !open && allRows.length > 0;
      const shown = collapsed ? [] : rows.slice(0, limit);
      const longest = lane === 'blocked' ? oldestBlockedDays(rows) : 0;
      const toggle =
        lane === 'done' && allRows.length && !forcedOpen
          ? `<button class="tb-done-toggle" data-toggle-done aria-expanded="${open}">${esc(t(open ? 'collapse' : 'expand'))}</button>`
          : '';
      const meta =
        lane === 'blocked' && longest
          ? `<span class="tb-lane-meta">${esc(t('longest', longest))}</span>`
          : '';
      const body = collapsed
        ? `<p class="tb-lane-empty">${esc(t('doneSummary', rows.length))}</p>`
        : shown.length
          ? shown.map((item) => renderCard(item)).join('') +
            (rows.length > limit
              ? `<button class="tb-more" data-more="${lane}">${esc(t('more', rows.length - limit))}</button>`
              : '')
          : `<p class="tb-lane-empty">${esc(t('laneEmpty'))}</p>`;
      return `<section class="tb-lane" data-lane="${lane}" aria-labelledby="tb-lane-${lane}">
        <div class="tb-lane-head">
          <span class="tb-dot ${lane}" aria-hidden="true"></span>
          <h2 id="tb-lane-${lane}">${esc(laneLabel(lane))}</h2>
          <span class="tb-count">${rows.length}</span>
          ${meta}${toggle}
        </div>
        <div class="tb-lane-body">${body}${open && older && !forcedOpen ? '<button class="tb-more" data-history>' + esc(t(state.showHistory ? 'hideHistory' : 'showHistory')) + '</button>' : ''}</div>
      </section>`;
    }).join('');
  }

  function renderCard(item) {
    const blocked = item.status === 'blocked';
    const outcome = outcomeLabel(item);
    const owner = ownerLabel(item);
    const project = projectLabel(item.projectPath);
    const thread = threadLabel(item);
    const reason = blocked ? item.blockerReason || t('noBlocker') : '';
    const label = joinParts([
      item.title,
      laneLabel(item.status),
      owner,
      projectPathLabel(item.projectPath),
      blocked && item.blockerReason ? `${t('laneBlocked')}：${reason}` : '',
      outcome,
      item.sourcePath && t('openSource'),
      thread,
    ]);
    const kind =
      item.kind === 'pr_tracking' || item.kind === 'issue_tracking'
        ? `<span class="tb-kind" role="img" aria-label="${esc(t(item.kind === 'pr_tracking' ? 'kindPr' : 'kindIssue'))}" title="${esc(t(item.kind === 'pr_tracking' ? 'kindPr' : 'kindIssue'))}">${icon(item.kind === 'pr_tracking' ? 'pr' : 'issue')}</span>`
        : '';
    const banner = blocked && (item.blockerReason || item.sourcePath)
      ? `<div class="tb-blocked-banner"><span class="tb-blocked-label">${esc(t('laneBlocked'))}</span><span class="tb-blocked-reason${item.blockerReason ? '' : ' is-missing'}">${esc(reason)}</span></div>`
      : '';
    const note = item.note && item.status !== 'done' ? `<p class="tb-card-note">${esc(item.note)}</p>` : '';
    const outcomeChip = outcome
      ? `<span class="tb-outcome ${esc(item.endState)}">${esc(outcome)}</span>`
      : '';
    const meta = `
      <div class="tb-card-meta">
        ${ownerAvatar(item)}
        <span class="tb-owner" title="${esc(owner)}">${esc(owner)}</span>
        <span class="tb-sep">·</span>
        <span class="tb-project" title="${esc(item.projectPath)}">${esc(project)}</span>
        <span class="tb-sep">·</span>
        <time data-ts="${item.updatedAt || ''}" data-kind="${esc(item.status)}" title="${esc(dateTitle(item.updatedAt))}">${esc(timeLabel(item))}</time>
        ${item.featureId ? `<span class="tb-feature" title="${esc(item.featureId)}">${esc(item.featureId)}</span>` : ''}
      </div>
      <div class="tb-source-line">${icon('chat', 12)}<span>${esc(thread)}</span></div>`;
    const inner = `${banner}
      <div class="tb-card-head">
        <span class="tb-dot ${item.status}" aria-hidden="true"></span>
        <h3 class="tb-card-title">${esc(item.title)}</h3>
        ${kind}
      </div>
      ${note}${outcomeChip}${meta}`;
    if (!item.sourcePath) {
      return `<div class="tb-card tb-card-static" aria-label="${esc(label)}">${inner}</div>`;
    }
    return `<a class="tb-card" href="${esc(item.sourcePath)}" data-open-task aria-label="${esc(label)}">${inner}</a>`;
  }

  function ownerAvatar(item) {
    const owner = ownerLabel(item);
    const unassigned = !item.ownerName && !item.ownerCatId;
    return `<span class="tb-owner-avatar ${unassigned ? 'is-unassigned' : ownerColor(item.ownerCatId || owner)}" aria-hidden="true">${esc(unassigned ? '—' : ownerInitial(owner))}</span>`;
  }

  function projectPathLabel(path) {
    return path && path !== 'default' ? path : t('unclassified');
  }

  function renderList(base) {
    const tabs = [['all', t('all'), base.length]].concat(
      STATUSES.map((status) => [status, laneLabel(status), base.filter((item) => item.status === status).length]),
    );
    const active = state.status || 'all';
    const tabsHtml = `<div class="tb-tabs" role="group" aria-label="${esc(t('tabStatus'))}">${tabs
      .map(
        ([value, label, count]) =>
          `<button class="tb-tab" data-status-tab="${value}" aria-pressed="${active === value}">${esc(label)} <span class="tb-tab-n">${count}</span></button>`,
      )
      .join('')}</div>`;
    const rows = state.status ? sortLane(state.status, base.filter((item) => item.status === state.status)) : STATUS_ORDER.flatMap((status) => sortLane(status, base.filter((item) => item.status === status)));
    const shown = rows.slice(0, state.listLimit);
    const list = shown.length
      ? shown.map((item) => renderRow(item)).join('') +
        (rows.length > state.listLimit
          ? `<button class="tb-list-more" data-list-more>${esc(t('listMore', rows.length - state.listLimit))}</button>`
          : '')
      : `<p class="tb-list-empty">${esc(base.length ? t('laneEmpty') : t('emptyFilteredTitle'))}</p>`;
    return `${tabsHtml}<div class="tb-rows">${list}</div>`;
  }

  function renderRow(item) {
    const blocked = item.status === 'blocked';
    const outcome = outcomeLabel(item);
    const owner = ownerLabel(item);
    const project = projectLabel(item.projectPath);
    const thread = threadLabel(item);
    const reason = blocked ? item.blockerReason || t('noBlocker') : '';
    const label = joinParts([
      item.title,
      laneLabel(item.status),
      owner,
      projectPathLabel(item.projectPath),
      blocked && item.blockerReason ? `${t('laneBlocked')}：${reason}` : '',
      outcome,
      item.sourcePath && t('openSource'),
      thread,
    ]);
    const inner = `<span class="tb-dot ${item.status}" aria-hidden="true"></span>
      <span class="tb-row-main">
        <span class="tb-row-title">${esc(item.title)}</span>
        <span class="tb-row-sub">
          ${ownerAvatar(item)}
          <span class="tb-owner" title="${esc(owner)}">${esc(owner)}</span>
          <span class="tb-sep">·</span>
          <span class="tb-project" title="${esc(item.projectPath)}">${esc(project)}</span>
          <span class="tb-sep">·</span>
          <time data-ts="${item.updatedAt || ''}" data-kind="${esc(item.status)}" title="${esc(dateTitle(item.updatedAt))}">${esc(timeLabel(item))}</time>
          ${outcome ? `<span class="tb-outcome ${esc(item.endState)}">${esc(outcome)}</span>` : ''}
          ${item.featureId ? `<span class="tb-feature">${esc(item.featureId)}</span>` : ''}
        </span>
        ${blocked && (item.blockerReason || item.sourcePath) ? `<span class="tb-row-blocker"><span class="tb-dot blocked" aria-hidden="true"></span>${esc(reason)}</span>` : ''}
      </span>`;
    const cls = `tb-row${blocked ? ' is-blocked' : ''}${item.sourcePath ? '' : ' is-static'}`;
    if (!item.sourcePath) {
      return `<div class="${cls}" aria-label="${esc(label)}">${inner}</div>`;
    }
    return `<a class="${cls}" href="${esc(item.sourcePath)}" data-open-task aria-label="${esc(label)}">${inner}</a>`;
  }

  function renderSkeleton() {
    const lane = `<div class="tb-skeleton-lane" aria-hidden="true">
      <div class="tb-sk-head"><span class="tb-dot" style="opacity:.35"></span><span class="tb-sk-line w40"></span><span class="tb-sk-line" style="width:18px;margin-left:auto"></span></div>
      <div class="tb-sk-card"><span class="tb-sk-line w85"></span><span class="tb-sk-line w60"></span><span class="tb-sk-line w40"></span></div>
      <div class="tb-sk-card"><span class="tb-sk-line w60"></span><span class="tb-sk-line w85"></span><span class="tb-sk-line w40"></span></div>
    </div>`;
    const row = `<div class="tb-sk-row" aria-hidden="true"><span class="tb-dot"></span><span class="tb-sk-line"></span><span class="tb-sk-line"></span></div>`;
    return `<div class="tb-board" aria-hidden="true">${lane.repeat(4)}</div>
      <div class="tb-list" aria-hidden="true">
        <div class="tb-tabs">${'<span class="tb-sk-line" style="width:54px;height:28px;border-radius:6px"></span>'.repeat(5)}</div>
        <div class="tb-rows">${row.repeat(4)}</div>
      </div>`;
  }

  function renderError() {
    return '<div class="tb-state" role="status"><h2>' + esc(t('errorTitle')) +
      '</h2><button class="tb-btn" data-retry>' + esc(t('retry')) + '</button></div>';
  }

  function renderEmpty(kind) {
    const scoped = kind === 'scope';
    return '<div class="tb-state"><h2>' + esc(t(scoped ? 'emptyScopeTitle' : 'emptyTitle')) +
      '</h2><p>' + esc(t(scoped ? 'emptyScopeBody' : 'emptyBody')) + '</p><button class="tb-btn" ' +
      (scoped ? 'data-clear-scope' : 'data-retry') + '>' + esc(t(scoped ? 'viewAll' : 'refresh')) + '</button></div>';
  }

  function tickTimes() {
    root.querySelectorAll('time[data-ts]').forEach((el) => {
      const ts = Number(el.dataset.ts);
      const kind = el.dataset.kind;
      if (!ts) {
        el.textContent = t('timeUnknown');
        return;
      }
      const days = Math.floor((state.now - ts) / 86_400_000);
      el.textContent =
        (kind === 'doing' || kind === 'blocked') && days >= 3 ? t('daysStale', days) : ago(ts);
    });
  }

  function restoreFocus(selector) {
    requestAnimationFrame(() => {
      const el = root.querySelector(selector);
      if (el) el.focus();
    });
  }

  function renderAll() {
    root.querySelector('.tb-toolbar').classList.toggle('is-empty', !state.items.length);
    updateFilters();
    renderStatusLine();
    renderNotice();
    renderResults();
    updateRefreshButton();
  }

  // ---------- actions ----------
  function clearFilters() {
    state.search = '';
    state.scope = '';
    state.project = '';
    state.owner = '';
    state.feature = '';
    state.kind = '';
    state.status = '';
    remember();
    resetLimits();
    const input = root.querySelector('#tb-search');
    if (input) input.value = '';
    renderAll();
    const search = root.querySelector('#tb-search');
    if (search) search.focus();
  }

  function onClick(event) {
    const clear = event.target.closest('[data-clear]');
    if (clear) {
      event.preventDefault();
      clearFilters();
      return;
    }
    const clearScope = event.target.closest('[data-clear-scope]');
    if (clearScope) {
      state.scope = '';
      remember();
      resetLimits();
      renderAll();
      return;
    }
    if (event.target.closest('#tb-refresh')) lastAttempt = Date.now();
    const wideView = event.target.closest('[data-wide-view]');
    if (wideView) {
      state.preferList = wideView.dataset.wideView === 'list';
      renderResults();
      restoreFocus('[data-wide-view][aria-pressed="true"]');
      remember();
      return;
    }
    const viewMode = event.target.closest('[data-view-mode]');
    if (viewMode) {
      state.forceBoard = !state.forceBoard;
      renderResults();
      restoreFocus('[data-view-mode]');
      remember();
      return;
    }
    if (event.target.closest('[data-history]')) {
      state.showHistory = !state.showHistory;
      renderResults();
      restoreFocus('[data-history]');
      remember();
      return;
    }
    const retry = event.target.closest('[data-retry]');
    if (retry) {
      event.preventDefault();
      refreshBoard();
      return;
    }
    const more = event.target.closest('[data-more]');
    if (more) {
      const lane = more.dataset.more;
      state.limits[lane] = (state.limits[lane] || PAGE_SIZE) + PAGE_SIZE;
      renderResults();
      restoreFocus(`[data-more="${lane}"]`);
      return;
    }
    const listMore = event.target.closest('[data-list-more]');
    if (listMore) {
      state.listLimit += LIST_PAGE;
      renderResults();
      restoreFocus('[data-list-more]');
      return;
    }
    const done = event.target.closest('[data-toggle-done]');
    if (done) {
      state.doneOpen = !state.doneOpen;
      remember();
      renderResults();
      restoreFocus('[data-toggle-done]');
      return;
    }
    const tab = event.target.closest('[data-status-tab]');
    if (tab) {
      state.status = tab.dataset.statusTab === 'all' ? '' : tab.dataset.statusTab;
      remember();
      renderResults();
      restoreFocus(`[data-status-tab="${state.status || 'all'}"]`);
      return;
    }
    if (event.target.closest('[data-open-task]')) remember();
  }

  function onChange(event) {
    const select = event.target.closest('[data-filter]');
    if (!select) return;
    state[select.dataset.filter] = select.value;
    remember();
    resetLimits();
    renderAll();
    announce();
  }

  function onInput(event) {
    if (event.target.id !== 'tb-search') return;
    state.search = event.target.value;
    remember();
    resetLimits();
    renderStatusLine();
    renderNotice();
    renderResults();
  }

  function onKeyDown(event) {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    event.preventDefault();
    const search = root.querySelector('#tb-search');
    if (search) search.focus();
  }

})();
