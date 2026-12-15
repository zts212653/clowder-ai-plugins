(function () {
  'use strict';
  var I = window.SGI18n;
  var R = window.SGRender;
  var M = window.SGModel;
  var F = window.SGFormat;
  var request = window.SGBridge.request;
  var copy = window.SGBridge.copy;
  var governance = window.SGGovernance;

  var els = {
    empty: document.getElementById('empty'),
    registration: document.getElementById('registered-sources'),
    data: document.getElementById('data'),
    hero: document.getElementById('hero-card'),
    categoryFilters: document.getElementById('category-filters'),
    progress: document.getElementById('progress'),
    totals: document.getElementById('totals'),
    volumes: document.getElementById('volumes'),
    categories: document.getElementById('categories'),
    categoriesSection: document.getElementById('categories-section'),
    files: document.getElementById('files-table'),
    fileSection: document.getElementById('files-section'),
    filesTitle: document.getElementById('files-title'),
    viewSwitch: document.getElementById('view-switch'),
    pager: document.getElementById('pager'),
    unscanned: document.getElementById('unscanned'),
    scope: document.getElementById('scope'),
    scopeSection: document.getElementById('scope-section'),
    scopeNote: document.getElementById('scope-note'),
    notice: document.getElementById('notice'),
    meta: document.getElementById('scan-meta'),
    scanBtn: document.getElementById('scan-btn'),
    search: document.getElementById('file-search'),
    volume: document.getElementById('filter-volume'),
    thread: document.getElementById('filter-thread'),
    clear: document.getElementById('clear-filters'),
    resultCount: document.getElementById('result-count'),
    drawer: document.getElementById('drawer'),
  };

  var state = {
    phase: 'loading',
    report: null,
    summary: null,
    active: null,
    page: null,
    detailsAvailable: false,
    sourceUnavailable: false,
    needsLegacyPoll: false,
    confirmingSnapshot: false,
    registration: [],
    view: 'files',
    worktreePath: '',
    sourcePath: '',
    conversationPath: [],
    filters: { query: '', volume: '', threadId: '', category: '' },
    offset: 0,
    limit: 50,
    busy: false,
    filesLoading: false,
    notice: null,
    drawerTrigger: null,
    error: '',
    requestSeq: 0,
    summaryKey: '',
    volumeKey: null,
    filterOptionsKey: '',
    scanStartedAt: 0,
    lastScanMs: null,
    pollTimer: null,
    searchTimer: null,
    noticeTimer: null,
  };

  function num(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  function nullableNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function threadsById(report) {
    var result = {};
    (report.threads || []).forEach(function (thread) {
      if (thread && typeof thread.id === 'string') result[thread.id] = thread;
    });
    return result;
  }

  function mapVolume(volume) {
    return {
      id: String(volume.volume || '?'),
      mount: String(volume.volume || '?'),
      totalBytes: nullableNumber(volume.totalBytes),
      freeBytes: nullableNumber(volume.freeBytes),
      appLogicalBytes: num(volume.logicalBytes),
      appAllocatedBytes: volume.allocatedBytes === undefined ? null : volume.allocatedBytes,
      knownAllocatedBytes: num(volume.knownAllocatedBytes),
      unmeasuredFiles: num(volume.unmeasuredFiles),
      fileCount: num(volume.uniqueFiles === undefined ? volume.fileCount : volume.uniqueFiles),
    };
  }

  function mapCategory(category) {
    return {
      id: String(category.category || 'unknown'),
      label: M.categoryLabel(category.category),
      logicalBytes: num(category.logicalBytes),
      allocatedBytes: category.allocatedBytes === undefined ? null : category.allocatedBytes,
      knownAllocatedBytes: num(category.knownAllocatedBytes),
      unmeasuredFiles: num(category.unmeasuredFiles),
      reclaimableBytes: category.reclaimableBytes === undefined ? null : category.reclaimableBytes,
      fileCount: num(category.uniqueFiles === undefined ? category.fileCount : category.uniqueFiles),
      retention: M.retentionFor(category.category),
    };
  }

  function rootRole(category) {
    if (category === 'worktree') return 'worktree-root';
    if (category === 'native-session') return 'client-home';
    if (category === 'temp') return 'temp';
    return 'host-data';
  }

  function mapSummary(report) {
    var volumes = (report.volumes || []).map(mapVolume).sort(function (left, right) {
      return left.id.localeCompare(right.id);
    });
    var categories = (report.categories || []).map(mapCategory).sort(function (left, right) {
      return (right.allocatedBytes ?? -1) - (left.allocatedBytes ?? -1) || left.id.localeCompare(right.id);
    });
    var logical = 0;
    var allocated = volumes.length > 0 ? 0 : null;
    var files = 0;
    var knownAllocatedBytes = 0;
    var unmeasuredFiles = 0;
    volumes.forEach(function (volume) {
      logical += volume.appLogicalBytes;
      files += volume.fileCount;
      knownAllocatedBytes += volume.knownAllocatedBytes;
      unmeasuredFiles += volume.unmeasuredFiles;
      if (volume.appAllocatedBytes === null) allocated = null;
      else if (allocated !== null) allocated += volume.appAllocatedBytes;
    });
    var omissions = (report.omissions || []).map(function (row) {
      var count = num(row.count);
      return {
        rootId: String(row.path || ''),
        path: String(row.path || ''),
        reasonCode: String(row.reason || ''),
        count: count,
        reason: M.omissionReason(row.reason) + (count > 1 ? I.t('unscanned.occurrences', count) : ''),
        affectedBytes: null,
      };
    });
    var omissionCount = typeof report.omissionCount === 'number' ? report.omissionCount : omissions.length;
    return {
      scanId: report.scannedAt || 'current',
      state: omissions.length > 0 ? 'partial' : 'complete',
      generatedAt: Date.parse(report.scannedAt) || null,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      activeScan: null,
      totals: {
        logicalBytes: logical,
        allocatedBytes: allocated,
        knownAllocatedBytes: knownAllocatedBytes,
        unmeasuredFiles: unmeasuredFiles,
        fileCount: files,
        volumeCount: volumes.length,
      },
      volumes: volumes,
      categories: categories,
      worktreeCount: nullableNumber(report.worktreeCount),
      roots: (report.roots || []).map(function (root) {
        return {
          id: String(root.path || ''),
          path: String(root.path || ''),
          role: rootRole(root.category),
          category: String(root.category || 'unknown'),
          included: true,
          ...(root.optional ? { reason: I.t('scope.optional') } : {}),
        };
      }),
      rootsCount: typeof report.rootCount === 'number' ? report.rootCount : (report.roots || []).length,
      unscanned: omissions,
      unscannedCount: omissionCount,
      warnings: Array.isArray(report.warnings) ? report.warnings : [],
      revision: 0,
    };
  }

  function worktreeRootFor(path) {
    return M.worktreeOf(path, state.summary ? state.summary.roots : []);
  }

  function mapFilesPage(report) {
    var threads = threadsById(state.report || report);
    var rows = (report.files || []).map(function (row) {
      var category = String(row.category || 'unknown');
      return {
        id: String(row.path || ''),
        path: String(row.path || ''),
        volumeId: String(row.volume || '?'),
        category: category,
        source: M.sourceFor(row, threads),
        logicalBytes: num(row.logicalBytes),
        allocatedBytes: row.allocatedBytes === undefined ? null : row.allocatedBytes,
        modifiedAt: nullableNumber(row.modifiedAt),
        retention: M.retentionFor(category),
        worktreePath: String(row.worktreePath || '') || worktreeRootFor(row.path) || state.worktreePath || '',
        flags: row.duplicateOf ? ['hardlink-deduped'] : [],
      };
    });
    return {
      kind: 'files',
      scanId: report.scannedAt || 'current',
      revision: 0,
      rows: rows,
      nextOffset: typeof report.nextOffset === 'number' ? report.nextOffset : null,
      totalMatched: typeof report.total === 'number' ? report.total : null,
    };
  }

  function mapWorktreesPage(report) {
    var threads = threadsById(state.report || report);
    var source = Array.isArray(report.worktrees)
      ? report.worktrees
      : Array.isArray(report.directories)
        ? report.directories
        : null;
    if (!source) {
      return {
        kind: 'worktrees',
        unavailable: true,
        scanId: report.scannedAt || 'current',
        revision: 0,
        rows: [],
        nextOffset: null,
        totalMatched: 0,
      };
    }
    var rows = source.map(function (row) {
      var worktreePath = String(row.path || row.worktreePath || '');
      return {
        id: worktreePath,
        path: worktreePath,
        worktreePath: worktreePath,
        volumeId: String(row.volume || '?'),
        logicalBytes: num(row.logicalBytes),
        allocatedBytes: row.allocatedBytes === undefined ? null : row.allocatedBytes,
        fileCount: num(row.fileCount === undefined ? row.uniqueFiles : row.fileCount),
        source: M.sourceFor({ threadIds: row.threadIds || [], category: 'worktree' }, threads),
      };
    });
    return {
      kind: 'worktrees',
      scanId: report.scannedAt || 'current',
      revision: 0,
      rows: rows,
      nextOffset: typeof report.nextOffset === 'number' ? report.nextOffset : null,
      totalMatched: typeof report.total === 'number' ? report.total : rows.length,
    };
  }

  function mapPage(report) {
    if (state.view === 'conversations') {
      return { rows: report.conversations || [], nextOffset: report.nextOffset ?? null, totalMatched: report.total || 0 };
    }
    return state.view === 'worktrees' ? mapWorktreesPage(report) : mapFilesPage(report);
  }

  function syntheticProgress(body) {
    return {
      scanId: 'current',
      state: 'scanning',
      startedAt: (body && body.startedAt) || state.scanStartedAt || Date.now(),
      finishedAt: null,
      progress: (body && body.progress) || { phase: 'preparing', rootsDone: 0, rootsTotal: 0, filesSeen: 0 },
    };
  }

  function scanElapsed(scan) {
    return scan && scan.startedAt ? Math.max(0, Date.now() - scan.startedAt) : 0;
  }

  function scanEstimate(scan) {
    var elapsed = scanElapsed(scan);
    var progress = scan.progress;
    if (progress.phase === 'finalizing') return { text: I.t('estimate.finalizing') };
    if (state.lastScanMs && elapsed < state.lastScanMs) {
      return {
        text: I.t('estimate.remaining', F.durationText(state.lastScanMs - elapsed)),
        detail: I.t('estimate.basis', F.durationText(state.lastScanMs)),
      };
    }
    if (state.lastScanMs) return {
      text: I.t('estimate.overdue'),
      detail: I.t('estimate.last', F.durationText(state.lastScanMs)),
    };
    return { text: I.t('estimate.unknown'), detail: I.t('estimate.unknownDetail') };
  }

  function errorText(body) {
    if (body.error === 'host-capability-unavailable') {
      return I.t('error.hostCapability');
    }
    if (body.error === 'sources-unavailable') return I.t('error.sources');
    if (body.error === 'scan-incomplete') return I.t('error.incomplete');
    if (body.error === 'detail-index-unavailable') return I.t('error.detailIndex');
    if (body.confirming) return I.t('error.confirming');
    if (body.error === 'snapshot-commit-failed') {
      return state.summary ? I.t('error.commitKept') : I.t('error.commit');
    }
    return I.t('error.scan');
  }

  function setNotice(kind, text, action, autoHide) {
    clearTimeout(state.noticeTimer);
    state.notice = { kind: kind, text: text, action: action };
    if (autoHide) {
      state.noticeTimer = setTimeout(function () {
        state.notice = null;
        renderChrome();
      }, 3500);
    }
    renderChrome();
  }

  function render() {
    renderChrome();
    if (!state.summary) return;
    renderStatic();
    renderFilesView();
    var optionsKey = filterOptionsKey();
    if (optionsKey !== state.filterOptionsKey) {
      syncFilters();
      state.filterOptionsKey = optionsKey;
    }
  }

  function renderChrome() {
    var running = state.phase === 'running';
    var dataVisible = state.summary !== null;
    var showEmpty =
      state.phase === 'loading' ||
      state.phase === 'idle' ||
      state.phase === 'error' ||
      state.phase === 'unavailable';

    els.scanBtn.hidden = state.phase === 'unavailable' || state.sourceUnavailable;
    els.scanBtn.textContent = running ? I.t('scan.running') : dataVisible ? I.t('scan.again') : I.t('scan.start');
    els.scanBtn.disabled = running || state.busy || state.phase === 'loading';
    els.meta.textContent = metaText(running);

    R.clear(els.notice);
    if (state.notice) {
      els.notice.appendChild(R.renderNotice(state.notice.kind, state.notice.text, state.notice.action));
    }

    R.clear(els.progress);
    if (running) {
      var scan = state.active || syntheticProgress();
      var cancel = ['publishing', 'cancelling'].includes(scan.progress.phase) ? null : cancelScan;
      els.progress.appendChild(R.renderProgress(scan, { estimate: scanEstimate(scan), onCancel: cancel }));
    }

    R.clear(els.empty);
    els.empty.hidden = !showEmpty;
    if (showEmpty) {
      var kind = state.phase === 'loading' ? 'loading' : state.phase;
      els.empty.appendChild(
        R.renderEmpty(
          kind,
          { reason: state.error },
          { onReload: function () { void boot(); } },
        ),
      );
    }

    els.data.hidden = !dataVisible;
    els.hero.hidden = !dataVisible;
    els.registration.hidden = dataVisible || state.registration.length === 0;
    if (!els.registration.hidden && !els.registration.firstChild) {
      var roots = state.registration.map(function (root) {
        return { path: root.path, role: rootRole(root.category), category: root.category, pending: true };
      });
      els.registration.appendChild(R.renderScope({ roots: roots }));
    }
    if (!dataVisible) els.resultCount.textContent = '';
  }

  function summaryRenderKey(summary) {
    return [
      summary.scanId,
      summary.totals.logicalBytes,
      summary.totals.allocatedBytes,
      summary.totals.fileCount,
      summary.volumes.map(function (volume) { return volume.id + ':' + volume.appAllocatedBytes; }).join(','),
      summary.categories.map(function (category) {
        return category.id + ':' + category.logicalBytes + ':' + category.fileCount;
      }).join(','),
      summary.roots.length,
      summary.unscanned.length,
    ].join('|');
  }

  function renderStatic() {
    var summary = state.summary;
    var key = summaryRenderKey(summary);
    if (key !== state.summaryKey) {
      state.summaryKey = key;
      state.volumeKey = null;

      R.clear(els.unscanned);
      R.clear(els.scope);
      els.volumes.replaceChildren(R.renderVolumes(summary, chooseVolume));
      els.categoriesSection.hidden = summary.categories.length === 0;
      els.categories.replaceChildren(R.renderCategories(summary, { onCategory: pickCategory }));
      var unscanned = R.renderUnscanned(summary);
      if (unscanned) els.unscanned.appendChild(unscanned);
      var scope = R.renderScope(summary, state.detailsAvailable ? function (root) {
        state.view = 'files';
        state.worktreePath = '';
        state.sourcePath = root.path;
        state.filters = { query: '', volume: '', threadId: '', category: '' };
        void loadFiles(true);
        els.fileSection.scrollIntoView({ block: 'start' });
      } : null);
      els.scopeSection.hidden = !scope;
      if (scope) {
        els.scope.appendChild(scope);
        els.scopeNote.hidden = false;
      } else {
        els.scopeNote.hidden = true;
      }
    }
    syncCapacityFilters();
  }

  function syncCapacityFilters() {
    var selectedVolume = state.filters.volume;
    if (state.volumeKey !== selectedVolume) {
      state.volumeKey = selectedVolume;
      els.totals.replaceChildren(R.renderTotals(state.summary, selectedVolume));
      els.volumes.querySelectorAll('button[data-volume]').forEach(function (button) {
        button.setAttribute('aria-pressed', String(button.dataset.volume === selectedVolume));
      });
    }
    [els.categories, els.categoryFilters].forEach(function (group) {
      group.querySelectorAll('button[data-category]').forEach(function (button) {
        button.setAttribute('aria-pressed', String(button.dataset.category === state.filters.category));
      });
    });
  }

  function renderFilesView() {
    var loading = state.filesLoading;
    var page = state.page;
    els.files.setAttribute('aria-busy', loading ? 'true' : 'false');
    els.files.classList.toggle('is-loading', loading);

    els.fileSection.hidden = !state.detailsAvailable;
    if (!state.detailsAvailable) return;

    if (!loading || !page) {
      R.clear(els.files);
      R.clear(els.pager);
      if (loading) {
        els.files.appendChild(R.el('div', { class: 'table-loading', text: I.t('result.loading') }));
      } else if (state.view === 'conversations') {
        els.files.appendChild(R.el('div', { class: 'fold-body' }, (page?.rows || []).map(function (row) {
          var label = row.label + ' · ' + R.allocatedText(row.knownAllocatedBytes, row);
          var entry = row.hasChildren ? R.el('button', { class: 'btn ghost', type: 'button', text: label,
            onClick: function () { state.conversationPath.push(row); void loadFiles(true); } })
            : R.el('p', { class: 'fold-row', text: label });
          if (state.conversationPath.length !== 1 || row.id === '__unknown__') return entry;
          return R.el('div', { class: 'head-actions' }, [entry,
            R.el('button', { class: 'btn ghost', type: 'button', text: I.t('conversation.action.archive'),
              onClick: function () { void governance.changeConversation(row.id, 'archive'); } }),
            R.el('button', { class: 'btn ghost danger-text', type: 'button', text: I.t('conversation.action.trash'),
              onClick: function () { void governance.changeConversation(row.id, 'trash'); } })]);
        })));
      } else if (state.view === 'worktrees') {
        els.files.appendChild(
          R.renderWorktrees(page, {
            filtered: M.filterActive(state.filters),
            onDirectory: openWorktree,
            onClearFilters: clearFilters,
          }),
        );
      } else {
        els.files.appendChild(
          R.renderFiles(page, {
            filtered: M.filterActive(state.filters),
            onRow: openDrawer,
            onClearFilters: clearFilters,
          }),
        );
      }
      if (!loading) {
        var pager = R.renderPager(page, {
          offset: state.offset,
          busy: false,
          onPrev: previousPage,
          onNext: nextPage,
        });
        if (pager) els.pager.appendChild(pager);
      }
    }

    renderViewSwitch();
    if (els.filesTitle) {
      els.filesTitle.textContent = state.view === 'conversations'
        ? I.t('view.level', state.conversationPath.length)
        : state.view === 'worktrees'
        ? I.t('view.worktrees')
        : state.worktreePath
          ? I.t('view.worktree', M.worktreeName(state.worktreePath))
          : I.t('view.files');
    }
    syncFilterValues();
    syncCapacityFilters();
    els.resultCount.textContent = resultText();
    els.clear.hidden = !M.filterActive(state.filters);
  }

  function renderViewSwitch() {
    R.clear(els.viewSwitch);
    if (state.sourcePath) {
      els.viewSwitch.hidden = false;
      els.viewSwitch.appendChild(R.el('span', { class: 'view-label', text: state.sourcePath }));
      els.viewSwitch.appendChild(R.el('button', { class: 'btn ghost', type: 'button', text: I.t('view.allSources'),
        onClick: function () { state.sourcePath = ''; void loadFiles(true); } }));
      return;
    }
    els.viewSwitch.hidden = false;
    var grouped = state.view === 'conversations';
    var parent = state.conversationPath.at(-1);
    if (grouped && parent) {
      els.viewSwitch.appendChild(R.el('button', { class: 'btn ghost', type: 'button', text: I.t('view.back', parent.label),
        onClick: function () { state.conversationPath.pop(); void loadFiles(true); } }));
    }
    [
      [I.t('view.byFile'), state.view === 'files' && !state.worktreePath, switchToFiles],
      [state.worktreePath ? I.t('view.backToWorktrees') : I.t('view.byWorktree'), state.view === 'worktrees', openWorktrees],
      ...(state.filters.category === 'transcript' ? [[I.t('view.byConversation'), grouped, function () {
        state.view = 'conversations';
        state.conversationPath = [];
        void loadFiles(true);
      }]] : []),
    ].forEach(function (item) {
      els.viewSwitch.appendChild(R.el('button', { class: 'btn ghost', type: 'button', text: item[0],
        'aria-pressed': String(item[1]), onClick: item[2] }));
    });
  }

  function metaText(running) {
    if (!state.summary) return '';
    var parts = [];
    if (running) parts.push(I.t('meta.previous'));
    if (state.summary.generatedAt !== null) parts.push(I.t('meta.scannedAt', F.dateText(state.summary.generatedAt)));
    if (state.summary.state === 'partial') parts.push(I.t('state.partial'));
    if (!state.detailsAvailable) parts.push(I.t('meta.detailsStale'));
    return parts.join(' · ');
  }

  function resultText() {
    if (state.filesLoading) {
      return state.page ? I.t('result.updating') : I.t('result.loading');
    }
    if (!state.page) return '';
    if (state.page.unavailable) return I.t('result.worktreesUnavailable');
    var prefix = M.filterActive(state.filters) ? I.t('result.filtered') : '';
    var total = state.page.totalMatched;
    if (state.view === 'conversations') return I.t('result.items', F.countText(total), total);
    if (state.view === 'worktrees') {
      return prefix + I.t('result.worktrees', F.countText(total), total);
    }
    if (total === null) return prefix + I.t('result.pageFiles', F.countText(state.page.rows.length), state.page.rows.length);
    var duplicate =
      !M.filterActive(state.filters) &&
      total !== state.summary.totals.fileCount;
    return prefix + I.t('count.files', F.countText(total), total)
      + (state.worktreePath ? I.t('result.inWorktree') : '')
      + (duplicate ? I.t('result.duplicates') : '');
  }

  function filterOptionsKey() {
    if (!state.summary) return '';
    var threads = state.report && Array.isArray(state.report.threads) ? state.report.threads : [];
    return [
      state.summary.scanId,
      state.summary.volumes.map(function (volume) { return volume.id; }).join(','),
      state.summary.categories.map(function (category) { return category.id; }).join(','),
      threads.map(function (thread) { return thread.id + ':' + (thread.title || ''); }).join(','),
    ].join('|');
  }

  function syncFilterValues() {
    var volumes = state.summary ? state.summary.volumes || [] : [];
    var threads = state.report && Array.isArray(state.report.threads) ? state.report.threads : [];
    els.volume.value = state.filters.volume;
    els.thread.value = state.filters.threadId;
    els.volume.disabled = volumes.length === 0;
    els.thread.disabled = threads.length === 0;
    if (els.search.value !== state.filters.query) els.search.value = state.filters.query;
  }

  function syncFilters() {
    if (!state.summary) return;
    var volumes = state.summary.volumes || [];
    fillSelect(
      els.volume,
      volumes.map(function (volume) {
        return { value: volume.id, label: volume.id };
      }),
      I.t('volumes.all'),
    );
    var categories = state.summary.categories.length > 0
      ? state.summary.categories
      : M.knownCategories().map(function (id) { return { id: id, label: M.categoryLabel(id) }; });
    els.categoryFilters.replaceChildren(R.renderCategoryFilters(categories, chooseCategory));
    var threads = state.report && Array.isArray(state.report.threads) ? state.report.threads : [];
    fillSelect(
      els.thread,
      threads.map(function (thread) {
        return { value: thread.id, label: thread.title || thread.id };
      }),
      I.t('sources.all'),
    );
    syncFilterValues();
    syncCapacityFilters();
  }

  function fillSelect(select, options, allLabel) {
    var key = allLabel + '\u0000' + options.map(function (option) {
      return option.value + '\u0001' + option.label;
    }).join('\u0002');
    if (select._sgOptionsKey !== key) {
      select._sgOptionsKey = key;
      var fragment = document.createDocumentFragment();
      var all = document.createElement('option');
      all.value = '';
      all.textContent = allLabel;
      fragment.appendChild(all);
      options.forEach(function (option) {
        var node = document.createElement('option');
        node.value = option.value;
        node.textContent = option.label;
        fragment.appendChild(node);
      });
      select.replaceChildren(fragment);
    }
  }

  function queryFor(offset) {
    var query = {
      offset: String(offset),
      limit: String(state.limit),
      view: state.view,
      summary: 'false',
    };
    if (state.filters.query) query.query = state.filters.query;
    if (state.filters.volume) query.volume = state.filters.volume;
    if (state.filters.threadId) query.threadId = state.filters.threadId;
    if (state.filters.category) query.category = state.filters.category;
    if (state.view === 'files' && state.worktreePath) query.worktreePath = state.worktreePath;
    if (state.view === 'files' && state.sourcePath) query.sourcePath = state.sourcePath;
    if (state.view === 'files' && (state.filters.query || state.filters.volume || state.filters.category ||
      state.filters.threadId || state.sourcePath || state.worktreePath)) query.count = false;
    if (state.view === 'conversations') {
      delete query.threadId;
      state.conversationPath.forEach(function (row, index) {
        query[['projectId', 'threadId', 'catId'][index]] = row.id;
      });
    }
    return query;
  }

  function fetchState() {
    return request('GET', 'overview');
  }

  function fetchPage(offset) {
    return request('POST', 'scan', { query: queryFor(offset) });
  }

  function applyBody(body) {
    if (!body || typeof body !== 'object') throw new Error(I.t('error.emptyBody'));
    if (body.state === 'running') {
      state.phase = 'running';
      state.scanStartedAt = body.startedAt || state.scanStartedAt || Date.now();
      state.lastScanMs = body.previousDurationMs ?? state.lastScanMs;
      state.active = syntheticProgress(body);
      state.busy = false;
      renderChrome();
      schedulePoll(800);
      return;
    }
    if (body.state === 'idle') {
      state.phase = 'idle';
      state.active = null;
      state.scanStartedAt = 0;
      state.summary = null;
      state.detailsAvailable = false;
      state.page = null;
      state.report = null;
      state.offset = 0;
      state.busy = false;
      state.filesLoading = false;
      render();
      return;
    }
    if (body.state === 'error') {
      state.active = null;
      state.scanStartedAt = 0;
      state.busy = false;
      state.error = errorText(body);
      state.phase = state.summary
        ? 'ready'
        : body.error === 'host-capability-unavailable'
          ? 'unavailable'
          : 'error';
      render();
      if (body.confirming) setNotice('warn', state.error);
      else if (state.summary) {
        setNotice('danger', state.error, state.sourceUnavailable ? null : {
          label: I.t('action.retry'), onClick: function () { void startScan(); },
        });
      }
      return;
    }
    if (body.state === 'ready') {
      var wasRunning = state.phase === 'running';
      if (wasRunning && state.scanStartedAt) {
        state.lastScanMs = Date.now() - state.scanStartedAt;
      }
      state.report = body;
      state.summary = mapSummary(body);
      state.active = null;
      state.scanStartedAt = 0;
      state.phase = 'ready';
      state.busy = false;
      state.filesLoading = false;
      state.error = '';
      render();
      if (wasRunning) setNotice('ok', I.t('scan.complete'));
      return;
    }
    throw new Error(I.t('error.unknownState'));
  }

  async function applyScanPage(body) {
    var job = body.job || body;
    var wasConfirming = state.confirmingSnapshot;
    state.confirmingSnapshot = job.confirming === true;
    if (wasConfirming && !state.confirmingSnapshot) state.notice = null;
    if (state.confirmingSnapshot) schedulePoll(2000);
    if (body.registration) state.registration = body.registration;
    state.needsLegacyPoll = body.needsLegacyPoll === true;
    state.sourceUnavailable = job.error === 'host-capability-unavailable';
    if (body.state !== 'ready') {
      applyBody(job);
      return;
    }
    var replace = !state.summary || body.scannedAt !== state.summary.scanId ||
      state.detailsAvailable !== body.detailsAvailable;
    if (replace) {
      state.detailsAvailable = body.detailsAvailable;
      applyBody(body);
    }
    if (job.state === 'running' || job.state === 'error') applyBody(job);
    if (job.state === 'ready' && !replace && state.phase === 'running') applyBody(body);
    if (job.confirmed && (replace || wasConfirming)) setNotice('ok', I.t('scan.complete'));
    if (job.state === 'idle' && !replace && state.phase === 'running') {
      state.phase = 'ready';
      state.active = null;
      state.scanStartedAt = 0;
      renderChrome();
    }
    if (replace && state.detailsAvailable) await loadFiles(false);
  }

  async function boot() {
    if (!state.summary) state.phase = 'loading';
    render();
    try {
      await applyScanPage(await fetchState());
    } catch (error) {
      state.phase = state.summary ? 'ready' : 'error';
      state.error = error instanceof Error ? error.message : String(error);
      setNotice('danger', I.t('error.read', state.error), {
        label: I.t('action.retry'),
        onClick: function () { void boot(); },
      });
    }
  }

  async function startScan() {
    if (state.busy || state.phase === 'running') return;
    state.busy = true;
    state.notice = null;
    state.confirmingSnapshot = false;
    state.phase = 'running';
    state.scanStartedAt = Date.now();
    state.active = syntheticProgress();
    render();
    try {
      var body = await request('POST', 'scan', {});
      applyBody(body);
    } catch (error) {
      state.busy = false;
      state.active = null;
      state.scanStartedAt = 0;
      state.phase = state.summary ? 'ready' : 'idle';
      setNotice('danger', error instanceof Error ? error.message : String(error));
    }
  }

  async function cancelScan() {
    clearTimeout(state.pollTimer);
    try {
      var result = await request('POST', 'scan', { action: 'cancel' });
      await boot();
      if (result.state === 'idle') setNotice('ok', I.t('scan.stopped'));
    } catch (error) {
      setNotice('danger', error instanceof Error ? error.message : String(error));
      schedulePoll(1000);
    }
  }

  function schedulePoll(delay) {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, delay);
  }

  async function poll() {
    if (state.phase !== 'running' && !state.confirmingSnapshot) return;
    try {
      if (state.needsLegacyPoll) await request('GET', 'scan');
      await applyScanPage(await fetchState());
    } catch (error) {
      setNotice('warn', I.t('error.status', error instanceof Error ? error.message : String(error)));
      schedulePoll(3000);
    }
  }

  async function loadFiles(reset) {
    if (!state.detailsAvailable) return;
    if (reset) state.offset = 0;
    var seq = ++state.requestSeq;
    state.filesLoading = true;
    renderFilesView();
    try {
      var body = await fetchPage(state.offset);
      if (seq !== state.requestSeq) return;
      if (body.state === 'running') {
        applyBody(body);
        return;
      }
      if (body.state !== 'ready') {
        applyBody(body);
        return;
      }
      if (body.scannedAt && body.scannedAt !== state.summary.scanId) {
        await boot();
        return;
      }
      state.page = mapPage(body);
      state.filesLoading = false;
      renderFilesView();
    } catch (error) {
      if (seq !== state.requestSeq) return;
      state.filesLoading = false;
      renderFilesView();
      setNotice('danger', I.t('error.files', error instanceof Error ? error.message : String(error)));
    }
  }

  function chooseVolume(id) {
    if (state.filters.volume === id) return;
    state.filters.volume = id;
    syncFilterValues();
    syncCapacityFilters();
    void loadFiles(true);
  }

  function chooseCategory(id) {
    state.filters.category = id;
    state.view = id === 'worktree' ? 'worktrees' : 'files';
    state.conversationPath = [];
    state.sourcePath = '';
    state.worktreePath = '';
    syncCapacityFilters();
    void loadFiles(true);
  }

  function pickCategory(id) {
    chooseCategory(state.filters.category === id ? '' : id);
  }

  function openWorktrees() {
    chooseCategory('worktree');
  }

  function openWorktree(directory) {
    state.filters.category = 'worktree';
    state.view = 'files';
    state.worktreePath = directory.worktreePath || directory.path || '';
    state.filters.query = '';
    state.offset = 0;
    void loadFiles(true);
    var target = document.getElementById('files-section');
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  function switchToFiles() {
    state.view = 'files';
    state.worktreePath = '';
    state.conversationPath = [];
    void loadFiles(true);
  }

  function clearFilters() {
    state.filters = { query: '', volume: '', threadId: '', category: '' };
    state.view = 'files';
    state.worktreePath = '';
    state.sourcePath = '';
    state.offset = 0;
    els.search.value = '';
    void loadFiles(true);
  }

  function nextPage() {
    if (!state.page || state.page.nextOffset === null) return;
    state.offset = state.page.nextOffset;
    void loadFiles(false);
  }

  function previousPage() {
    if (state.offset <= 0) return;
    state.offset = Math.max(0, state.offset - state.limit);
    void loadFiles(false);
  }

  function openDrawer(row, trigger) {
    governance.close(false);
    state.drawerTrigger = trigger;
    R.clear(els.drawer);
    els.drawer.appendChild(
      R.renderDrawer(row, {
        onClose: function () { closeDrawer(); },
        onCopy: function (path) {
          copy(path)
            .then(function () {
              setNotice('ok', I.t('copy.done'), null, true);
            })
            .catch(function (error) {
              setNotice('danger', I.t('copy.failed', error instanceof Error ? error.message : String(error)));
            });
        },
      }),
    );
    els.drawer.hidden = false;
    els.drawer.scrollTop = 0;
    els.drawer.querySelector('button').focus({ preventScroll: true });
  }

  function closeDrawer(restoreFocus = true) {
    var trigger = state.drawerTrigger;
    state.drawerTrigger = null;
    els.drawer.hidden = true;
    R.clear(els.drawer);
    if (restoreFocus && trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  function bind() {
    els.scanBtn.addEventListener('click', function () { void startScan(); });
    els.search.addEventListener('input', function () {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(function () {
        state.filters.query = els.search.value.trim();
        void loadFiles(true);
      }, 300);
    });
    els.volume.addEventListener('change', function () {
      chooseVolume(els.volume.value);
    });
    els.thread.addEventListener('change', function () {
      state.filters.threadId = els.thread.value;
      void loadFiles(true);
    });
    els.clear.addEventListener('click', clearFilters);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !event.defaultPrevented && !els.drawer.hidden &&
          !document.querySelector('dialog[open]')) closeDrawer();
    });
  }

  governance.bind(setNotice, function () { closeDrawer(false); }, function () {
    return new Map((state.report?.threads || []).map(function (thread) {
      return [thread.id, thread.projectPath];
    }));
  });
  bind();
  void boot();
  void window.SGRetention.refresh();
})();
