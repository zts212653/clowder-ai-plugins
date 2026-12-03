(function () {
  'use strict';
  var R = window.SGRender;
  var M = window.SGModel;
  var F = window.SGFormat;
  var request = window.SGBridge.request;
  var copy = window.SGBridge.copy;

  var els = {
    empty: document.getElementById('empty'),
    registration: document.getElementById('registered-sources'),
    data: document.getElementById('data'),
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
    category: document.getElementById('filter-category'),
    clear: document.getElementById('clear-filters'),
    resultCount: document.getElementById('result-count'),
    drawer: document.getElementById('drawer'),
    archives: document.getElementById('conversation-archives'),
    archiveSearch: document.getElementById('conversation-archive-search'),
    archiveMore: document.getElementById('conversation-archive-more'),
    archiveStatus: document.getElementById('conversation-archive-status'),
    archiveItems: document.getElementById('conversation-archive-items'),
    conversationTrash: document.getElementById('conversation-trash'),
    trashStatus: document.getElementById('conversation-trash-status'),
    trashMore: document.getElementById('conversation-trash-more'),
    trashItems: document.getElementById('conversation-trash-items'),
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
    archiveFilters: {},
    archivePage: { nextOffset: null, read: 0 },
    trashPage: { nextOffset: null, read: 0 },
    offset: 0,
    limit: 50,
    busy: false,
    filesLoading: false,
    notice: null,
    drawerTrigger: null,
    error: '',
    requestSeq: 0,
    summaryKey: '',
    categoryKey: null,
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
        reason: M.omissionReason(row.reason) + (count > 1 ? ' · ' + count + ' 处' : ''),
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
          ...(root.optional ? { reason: '可选根' } : {}),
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
    if (progress.phase === 'finalizing') return { text: '正在汇总并建立筛选索引' };
    if (state.lastScanMs && elapsed < state.lastScanMs) {
      return {
        text: '预计还需约 ' + F.durationText(state.lastScanMs - elapsed),
        detail: '按上次扫描 ' + F.durationText(state.lastScanMs) + ' 估算',
      };
    }
    if (state.lastScanMs) return {
      text: '本次已超过上次用时，仍在扫描',
      detail: '上次扫描用时约 ' + F.durationText(state.lastScanMs),
    };
    return { text: '正在估算剩余时间', detail: '需要一次本机实测用时作为参考' };
  }

  function errorText(body) {
    if (body.error === 'host-capability-unavailable') {
      return '当前 Host 版本还不支持会话存储来源。更新 Host 后重试；插件不会自行猜测数据目录。';
    }
    if (body.error === 'sources-unavailable') return 'Host 未能读取会话存储来源。请稍后重试。';
    if (body.error === 'scan-incomplete') return '部分来源读取失败，仍显示上次可用的扫描结果。';
    if (body.error === 'detail-index-unavailable') return '本次文件明细写入失败，仍显示上次可用的扫描结果。';
    if (body.confirming) return '暂时无法确认本次刷新是否已保存，正在重新读取。';
    if (body.error === 'snapshot-commit-failed') {
      return state.summary ? '本次刷新未能保存，仍显示上次已提交的扫描结果。请重试。' : '扫描结果未能保存。请重试。';
    }
    if (body.error === 'scan-failed') return '扫描没有完成。请重试；如果一直失败，检查 Host 日志。';
    return '扫描没有完成。请重试；如果一直失败，检查 Host 日志。';
  }

  function setNotice(kind, text, action, autoHide) {
    clearTimeout(state.noticeTimer);
    state.notice = { kind: kind, text: text, action: action };
    if (autoHide) {
      state.noticeTimer = setTimeout(function () {
        state.notice = null;
        render();
      }, 3500);
    }
    render();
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
    els.scanBtn.textContent = running ? '正在扫描…' : '开始扫描';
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
      state.categoryKey = null;
      R.clear(els.totals);
      R.clear(els.volumes);
      R.clear(els.unscanned);
      R.clear(els.scope);
      els.totals.appendChild(R.renderTotals(summary));
      els.volumes.appendChild(R.renderVolumes(summary));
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
    if (state.categoryKey !== state.filters.category) {
      state.categoryKey = state.filters.category;
      R.clear(els.categories);
      els.categoriesSection.hidden = summary.categories.length === 0;
      if (!els.categoriesSection.hidden) {
        els.categories.appendChild(
          R.renderCategories(summary, {
            category: state.filters.category,
            onCategory: pickCategory,
          }),
        );
      }
    }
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
        els.files.appendChild(R.el('div', { class: 'table-loading', text: '正在读取清单…' }));
      } else if (state.view === 'conversations') {
        els.files.appendChild(R.el('div', { class: 'fold-body' }, (page?.rows || []).map(function (row) {
          var label = row.label + ' · ' + R.allocatedText(row.knownAllocatedBytes, row);
          var entry = row.hasChildren ? R.el('button', { class: 'btn ghost', type: 'button', text: label,
            onClick: function () { state.conversationPath.push(row); void loadFiles(true); } })
            : R.el('p', { class: 'fold-row', text: label });
          if (state.conversationPath.length !== 1 || row.id === '__unknown__') return entry;
          return R.el('div', { class: 'head-actions' }, [entry,
            R.el('button', { class: 'btn ghost', type: 'button', text: '归档',
              onClick: function () { void changeConversation(row.id, 'archive'); } }),
            R.el('button', { class: 'btn ghost danger-text', type: 'button', text: '移至回收站',
              onClick: function () { void changeConversation(row.id, 'trash'); } })]);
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
        ? ['项目', '会话', '成员', '运行段'][state.conversationPath.length]
        : state.view === 'worktrees'
        ? '工作树'
        : state.worktreePath
          ? '工作树 · ' + M.worktreeName(state.worktreePath)
          : '文件';
    }
    syncFilterValues();
    els.resultCount.textContent = resultText();
    els.clear.hidden = !M.filterActive(state.filters);
  }

  function renderViewSwitch() {
    R.clear(els.viewSwitch);
    if (state.sourcePath) {
      els.viewSwitch.hidden = false;
      els.viewSwitch.appendChild(R.el('span', { class: 'view-label', text: state.sourcePath }));
      els.viewSwitch.appendChild(R.el('button', { class: 'btn ghost', type: 'button', text: '查看全部来源',
        onClick: function () { state.sourcePath = ''; void loadFiles(true); } }));
      return;
    }
    if (state.filters.category === 'transcript') {
      els.viewSwitch.hidden = false;
      var grouped = state.view === 'conversations';
      var parent = state.conversationPath.at(-1);
      if (grouped && parent) {
        els.viewSwitch.appendChild(R.el('button', { class: 'btn ghost', type: 'button', text: '返回 · ' + parent.label,
          onClick: function () { state.conversationPath.pop(); void loadFiles(true); } }));
      }
      els.viewSwitch.appendChild(R.el('button', { class: 'btn ghost', type: 'button', text: grouped ? '按文件查看' : '按会话汇总',
        onClick: function () {
          state.view = grouped ? 'files' : 'conversations';
          state.conversationPath = [];
          void loadFiles(true);
        } }));
      return;
    }
    var visible = state.filters.category === 'worktree' || state.view === 'worktrees' || !!state.worktreePath;
    els.viewSwitch.hidden = !visible;
    if (!visible) return;
    var label = state.view === 'worktrees'
      ? '按实际工作树目录聚合，点击目录展开文件'
      : state.worktreePath
        ? '工作树 · ' + M.worktreeName(state.worktreePath)
        : '文件视图';
    els.viewSwitch.appendChild(R.el('span', { class: 'view-label', text: label }));
    if (state.view === 'worktrees') {
      els.viewSwitch.appendChild(R.el('button', {
        class: 'btn ghost',
        type: 'button',
        text: '按文件查看',
        onClick: switchToFiles,
      }));
    } else if (state.worktreePath) {
      els.viewSwitch.appendChild(R.el('button', {
        class: 'btn ghost',
        type: 'button',
        text: '返回工作树',
        onClick: openWorktrees,
      }));
    } else {
      els.viewSwitch.appendChild(R.el('button', {
        class: 'btn ghost',
        type: 'button',
        text: '按工作树汇总',
        onClick: openWorktrees,
      }));
    }
  }

  function metaText(running) {
    if (!state.summary) return '';
    var parts = [];
    if (running) parts.push('上次结果');
    if (state.summary.generatedAt !== null) parts.push('扫描于 ' + F.dateText(state.summary.generatedAt));
    if (state.summary.state === 'partial') parts.push('部分完成');
    if (!state.detailsAvailable) parts.push('重新扫描可更新文件明细');
    return parts.join(' · ');
  }

  function resultText() {
    if (state.filesLoading) {
      return state.page ? '正在更新… · 保留上次可用结果' : '正在读取清单…';
    }
    if (!state.page) return '';
    if (state.page.unavailable) return '工作树汇总不可用 · 请重新扫描或更新 Host';
    var prefix = M.filterActive(state.filters) ? '筛选后 ' : '';
    if (state.view === 'conversations') return F.countText(state.page.totalMatched) + ' 项';
    if (state.view === 'worktrees') {
      return prefix + F.countText(state.page.totalMatched) + ' 个工作树 · 文件数为各目录内路径数';
    }
    if (state.page.totalMatched === null) return prefix + '本页 ' + F.countText(state.page.rows.length) + ' 个文件';
    var duplicate =
      !M.filterActive(state.filters) &&
      state.page.totalMatched !== state.summary.totals.fileCount;
    return prefix + F.countText(state.page.totalMatched) + ' 个文件'
      + (state.worktreePath ? ' · 当前工作树目录内' : '')
      + (duplicate ? ' · 清单含重复路径，总量按文件身份去重' : '');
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
    var categories = state.summary ? state.summary.categories || [] : [];
    els.volume.value = state.filters.volume;
    els.thread.value = state.filters.threadId;
    els.category.value = state.filters.category;
    els.volume.disabled = volumes.length === 0;
    els.thread.disabled = threads.length === 0;
    els.category.disabled = categories.length === 0;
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
      '全部卷',
    );
    var categories = state.summary.categories.length > 0
      ? state.summary.categories.map(function (category) {
          return {
            value: category.id,
            label: category.id === 'worktree' && state.summary.worktreeCount !== null
              ? category.label + ' · ' + F.countText(state.summary.worktreeCount) + ' 个目录'
              : category.label + ' · ' + F.countText(category.fileCount),
          };
        })
      : M.knownCategories().map(function (id) {
          return { value: id, label: M.categoryLabel(id) };
        });
    fillSelect(els.category, categories, '全部类别');
    var threads = state.report && Array.isArray(state.report.threads) ? state.report.threads : [];
    fillSelect(
      els.thread,
      threads.map(function (thread) {
        return { value: thread.id, label: thread.title || thread.id };
      }),
      '全部来源',
    );
    syncFilterValues();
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
    if (!body || typeof body !== 'object') throw new Error('存储清单返回了空结果。');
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
          label: '重试', onClick: function () { void startScan(); },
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
      if (wasRunning) setNotice('ok', '扫描完成。');
      return;
    }
    throw new Error('存储清单返回了未知状态。');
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
    if (job.confirmed && (replace || wasConfirming)) setNotice('ok', '扫描完成。');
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
      setNotice('danger', '读取存储清单失败：' + state.error, {
        label: '重试',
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
      if (result.state === 'idle') setNotice('ok', '已停止扫描。');
    } catch (error) {
      setNotice('danger', error instanceof Error ? error.message : String(error));
      schedulePoll(1000);
    }
  }

  async function readRetainedConversations(archived, offset = 0) {
    var status = archived ? els.archiveStatus : els.trashStatus;
    var list = archived ? els.archiveItems : els.trashItems;
    var collection = archived ? 'archived' : 'trash';
    var page = archived ? state.archivePage : state.trashPage;
    var more = archived ? els.archiveMore : els.trashMore;
    var read = ++page.read;
    var filters = state.archiveFilters;
    if (!offset) {
      page.nextOffset = null;
      more.hidden = true;
    }
    more.disabled = true;
    try {
      var response = await request('POST', 'conversation-lifecycle', {
        action: archived ? 'list-archived' : 'list-trash',
        ...(archived ? filters : {}),
        ...(offset ? { offset: offset } : {}),
      });
      if (read !== page.read) return;
      if (!Array.isArray(response[collection])) {
        status.textContent = response.reason === 'invalid-request' && (archived || offset)
          ? (archived ? '当前宿主尚未提供归档筛选或分页。' : '当前宿主尚未提供回收站分页。')
          : '当前宿主尚未提供此会话管理能力。';
        return;
      }
      status.textContent = response[collection].length || offset ? '' : archived
        ? (filters.query || filters.project ? '没有符合筛选条件的归档会话。' : '当前账号没有已归档会话。')
        : '会话回收站为空。';
      var rows = response[collection].map(function (thread) {
        return R.el('li', { class: 'retention-row' }, [
          R.el('div', {}, [
            R.el('strong', { text: thread.title || '未命名会话' }),
            ...(thread.projectPath ? [R.el('p', { class: 'retention-path', text: thread.projectPath })] : []),
          ]),
          R.el('button', { class: 'btn ghost', type: 'button', text: archived ? '取消归档' : '恢复',
            onClick: function () { void changeConversation(thread.threadId, archived ? 'unarchive' : 'restore'); } }),
        ]);
      });
      if (offset) list.append(...rows);
      else list.replaceChildren(...rows);
      page.nextOffset = response.nextOffset ?? null;
      more.hidden = page.nextOffset === null;
    } catch {
      if (read !== page.read) return;
      status.textContent = '暂时无法读取会话列表。';
    } finally {
      if (read === page.read) more.disabled = false;
    }
  }

  async function changeConversation(threadId, intent) {
    try {
      var plan = await request('POST', 'conversation-lifecycle', { action: 'plan', threadId: threadId, intent: intent });
      if (!plan.planId) {
        setNotice('warn', plan.state === 'unavailable' ? '当前宿主尚未提供此会话管理能力。' : '无法为此会话准备操作，请核对当前状态。');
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
        setNotice('ok', receipts[intent]);
        if (els.archives.open) await readRetainedConversations(true);
        if (els.conversationTrash.open) await readRetainedConversations(false);
      } else {
        var errors = { 'restore-path-occupied': '原执行记录路径已被占用。请核对路径后再恢复。',
          'thread-working': '会话仍有运行中的任务。请等待完成后再试。' };
        setNotice('warn', errors[receipt.reason] || '会话状态已变化，请重新核对。');
      }
    } catch {
      setNotice('danger', '会话状态暂时无法更新。');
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
      setNotice('warn', '扫描状态暂时读不到：' + (error instanceof Error ? error.message : String(error)));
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
      setNotice('danger', '文件清单读取失败：' + (error instanceof Error ? error.message : String(error)));
    }
  }

  function chooseCategory(id) {
    state.filters.category = id;
    state.view = id === 'worktree' ? 'worktrees' : 'files';
    state.conversationPath = [];
    state.sourcePath = '';
    state.worktreePath = '';
    state.offset = 0;
    if (state.summary) {
      state.categoryKey = null;
      renderStatic();
    }
    void loadFiles(true);
  }

  function pickCategory(id) {
    if (state.filters.category === id) {
      state.filters.category = '';
      state.view = 'files';
      state.worktreePath = '';
      state.offset = 0;
      if (state.summary) {
        state.categoryKey = null;
        renderStatic();
      }
      void loadFiles(true);
    } else {
      chooseCategory(id);
    }
    var target = document.getElementById('files-section');
    if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  function openWorktrees() {
    state.filters.category = 'worktree';
    state.view = 'worktrees';
    state.worktreePath = '';
    state.offset = 0;
    if (state.summary) {
      state.categoryKey = null;
      renderStatic();
    }
    void loadFiles(true);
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
    state.offset = 0;
    void loadFiles(true);
  }

  function clearFilters() {
    state.filters = { query: '', volume: '', threadId: '', category: '' };
    state.view = 'files';
    state.worktreePath = '';
    state.sourcePath = '';
    state.offset = 0;
    els.search.value = '';
    if (state.summary) {
      state.categoryKey = null;
      renderStatic();
    }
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
    state.drawerTrigger = trigger;
    R.clear(els.drawer);
    els.drawer.appendChild(
      R.renderDrawer(row, {
        onClose: closeDrawer,
        onCopy: function (path) {
          copy(path)
            .then(function () {
              setNotice('ok', '路径已复制。', null, true);
            })
            .catch(function (error) {
              setNotice('danger', '复制失败：' + (error instanceof Error ? error.message : String(error)));
            });
        },
      }),
    );
    els.drawer.hidden = false;
    els.drawer.scrollTop = 0;
    els.drawer.querySelector('button').focus({ preventScroll: true });
  }

  function closeDrawer() {
    var trigger = state.drawerTrigger;
    var restoreFocus = els.drawer.contains(document.activeElement);
    state.drawerTrigger = null;
    els.drawer.hidden = true;
    R.clear(els.drawer);
    if (restoreFocus && trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  function bind() {
    els.archives.addEventListener('toggle', function () {
      if (els.archives.open) void readRetainedConversations(true);
    });
    window.SGBridge.bindFormAction(els.archiveSearch, function () {
      var fields = new FormData(els.archiveSearch);
      state.archiveFilters = Object.fromEntries([...fields].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
      void readRetainedConversations(true);
    });
    els.archiveMore.addEventListener('click', function () {
      if (state.archivePage.nextOffset !== null) void readRetainedConversations(true, state.archivePage.nextOffset);
    });
    els.conversationTrash.addEventListener('toggle', function () {
      if (els.conversationTrash.open) void readRetainedConversations(false);
    });
    els.trashMore.addEventListener('click', function () {
      if (state.trashPage.nextOffset !== null) void readRetainedConversations(false, state.trashPage.nextOffset);
    });
    els.scanBtn.addEventListener('click', function () { void startScan(); });
    els.search.addEventListener('input', function () {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(function () {
        state.filters.query = els.search.value.trim();
        void loadFiles(true);
      }, 300);
    });
    els.volume.addEventListener('change', function () {
      state.filters.volume = els.volume.value;
      void loadFiles(true);
    });
    els.thread.addEventListener('change', function () {
      state.filters.threadId = els.thread.value;
      void loadFiles(true);
    });
    els.category.addEventListener('change', function () {
      chooseCategory(els.category.value);
    });
    els.clear.addEventListener('click', clearFilters);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !els.drawer.hidden) closeDrawer();
    });
  }

  bind();
  void boot();
})();
