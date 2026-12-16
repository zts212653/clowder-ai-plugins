(function () {
  'use strict';
  var I = window.SGI18n;
  var CATEGORY_RETENTION = {
    transcript: 'protected',
    'native-session': 'protected',
    attachment: 'protected',
    work: 'protected',
    worktree: 'mixed',
    git: 'protected',
    database: 'protected',
    temp: 'rebuildable',
    log: 'protected',
    recovery: 'protected',
    archive: 'protected',
    export: 'protected',
    cache: 'rebuildable',
    plugin: 'protected',
    unknown: 'unknown',
  };
  var KNOWN_CATEGORIES = [
    'transcript',
    'native-session',
    'attachment',
    'work',
    'worktree',
    'git',
    'database',
    'temp',
    'log',
  ];

  function categoryLabel(id) {
    return I.label('category.', id);
  }

  function roleLabel(role) {
    return I.label('role.', role);
  }

  function flagLabel(flag) {
    return I.label('flag.', flag);
  }

  function phaseLabel(phase) {
    return I.label('phase.', phase);
  }

  function sourceLabel(source) {
    var base = I.label('source.', source && source.kind, I.t('source.unknown'));
    var label = source && source.label;
    return label ? base + ' · ' + label : base;
  }

  function retainLabel(value) {
    return I.label('retain.', value);
  }

  function retentionFor(category) {
    return CATEGORY_RETENTION[category] || 'unknown';
  }

  function knownCategories() {
    return KNOWN_CATEGORIES.slice();
  }

  function omissionReason(reason) {
    return I.label('omission.', reason);
  }

  function sourceFor(row, threadsById) {
    var ids = Array.isArray(row.threadIds) ? row.threadIds : [];
    if (ids.length === 0) {
      if (row.category === 'git' || row.category === 'database') return { kind: 'shared' };
      return { kind: 'unknown' };
    }
    var thread = threadsById && threadsById[ids[0]];
    var label = thread && thread.title ? thread.title : ids[0];
    if (ids.length > 1) label += ' +' + (ids.length - 1);
    return { kind: 'thread', id: ids[0], label: label };
  }

  function baseName(path) {
    var parts = String(path || '').split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : String(path || '');
  }

  function extensionOf(path) {
    var name = baseName(path).toLowerCase();
    var index = name.lastIndexOf('.');
    return index > 0 && index < name.length - 1 ? name.slice(index + 1) : '';
  }

  function fileType(path) {
    if (/\.avd[\\/]snapshots[\\/][^\\/]+[\\/]ram\.img$/i.test(path))
      return { id: 'disk-image', label: I.t('type.disk-image'), note: I.t('type.emulator-snapshot') };
    var ext = extensionOf(path);
    if (['img', 'iso', 'vhd', 'vhdx', 'qcow2', 'dmg', 'vmdk', 'wim', 'vdi'].indexOf(ext) >= 0)
      return { id: 'disk-image', label: I.t('type.disk-image') };
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico', 'avif', 'heic', 'tif', 'tiff'].indexOf(ext) >= 0)
      return { id: 'image', label: I.t('type.image') };
    if (['jsonl', 'json', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv'].indexOf(ext) >= 0)
      return { id: 'data', label: I.t('type.data') };
    if (['sqlite', 'sqlite3', 'db', 'sql'].indexOf(ext) >= 0) return { id: 'database', label: I.t('type.database') };
    if (['log', 'out', 'err'].indexOf(ext) >= 0) return { id: 'log', label: I.t('type.log') };
    if (['md', 'txt', 'rst', 'adoc'].indexOf(ext) >= 0) return { id: 'text', label: I.t('type.text') };
    if (['zip', 'tar', 'gz', 'tgz', 'zst', 'zstd', '7z', 'rar', 'bz2', 'xz'].indexOf(ext) >= 0)
      return { id: 'archive', label: I.t('type.archive') };
    if (['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'swift', 'sh', 'ps1', 'bat', 'cmd', 'css', 'scss', 'html', 'vue', 'svelte'].indexOf(ext) >= 0)
      return { id: 'source', label: I.t('type.source') };
    if (['exe', 'dll', 'so', 'dylib', 'bin', 'node', 'wasm'].indexOf(ext) >= 0)
      return { id: 'binary', label: I.t('type.binary') };
    if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods'].indexOf(ext) >= 0)
      return { id: 'document', label: I.t('type.document') };
    if (['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'].indexOf(ext) >= 0) return { id: 'video', label: I.t('type.video') };
    if (['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'].indexOf(ext) >= 0) return { id: 'audio', label: I.t('type.audio') };
    if (!ext) return { id: 'unknown', label: I.t('type.unknown') };
    return { id: 'other', label: I.t('type.other', ext.toUpperCase()) };
  }

  function worktreeName(path) {
    return baseName(path) || String(path || '');
  }

  function worktreeOf(path, roots) {
    var target = String(path || '');
    var matches = (roots || []).filter(function (root) {
      if (!root || root.category !== 'worktree' || !root.path) return false;
      var prefix = String(root.path).replace(/[\\/]+$/, '') + '\\';
      var alt = String(root.path).replace(/[\\/]+$/, '') + '/';
      return target.toLowerCase() === String(root.path).toLowerCase()
        || target.toLowerCase().indexOf(prefix.toLowerCase()) === 0
        || target.toLowerCase().indexOf(alt.toLowerCase()) === 0;
    }).sort(function (left, right) {
      return String(right.path).length - String(left.path).length;
    });
    return matches.length > 0 ? String(matches[0].path) : '';
  }

  function isTerminalScan(scan) {
    return scan !== null && ['complete', 'partial', 'failed', 'cancelled'].indexOf(scan.state) >= 0;
  }

  function viewPhase(summary, active) {
    if (active !== null && ['queued', 'scanning'].indexOf(active.state) >= 0) return 'scanning';
    if (summary === null || summary.state === 'idle') return 'idle';
    return 'ready';
  }

  function scanProgressPercent(scan) {
    if (!scan || !scan.progress || scan.progress.rootsTotal <= 0) return null;
    return Math.min(100, Math.max(0, (scan.progress.rootsDone / scan.progress.rootsTotal) * 100));
  }

  function filterActive(filters) {
    return !!(filters && (filters.query || filters.volume || filters.threadId || filters.category));
  }

  function pageRange(page) {
    if (!page || !page.rows || page.rows.length === 0) return { start: 0, end: 0, total: page ? page.totalMatched : 0 };
    return { start: 1, end: page.rows.length, total: page.totalMatched };
  }

  function categoryOptions(categories) {
    return (categories || []).map(function (category) {
      return { value: category.id, label: category.label || categoryLabel(category.id), count: category.fileCount };
    });
  }

  function volumeOptions(volumes) {
    return (volumes || []).map(function (volume) {
      return { value: volume.id, label: volume.id };
    });
  }

  window.SGModel = {
    categoryLabel: categoryLabel,
    roleLabel: roleLabel,
    flagLabel: flagLabel,
    phaseLabel: phaseLabel,
    sourceLabel: sourceLabel,
    retainLabel: retainLabel,
    retentionFor: retentionFor,
    knownCategories: knownCategories,
    omissionReason: omissionReason,
    sourceFor: sourceFor,
    baseName: baseName,
    fileType: fileType,
    worktreeName: worktreeName,
    worktreeOf: worktreeOf,
    isTerminalScan: isTerminalScan,
    viewPhase: viewPhase,
    scanProgressPercent: scanProgressPercent,
    filterActive: filterActive,
    pageRange: pageRange,
    categoryOptions: categoryOptions,
    volumeOptions: volumeOptions,
  };
})();
