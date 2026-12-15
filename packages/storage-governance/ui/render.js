(function () {
  'use strict';
  var I = window.SGI18n;
  var F = window.SGFormat;
  var M = window.SGModel;

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'text') node.textContent = String(value);
        else if (key === 'class') node.className = value;
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
        else if (key === 'disabled' || key === 'hidden' || key === 'checked') node[key] = Boolean(value);
        else node.setAttribute(key, String(value));
      });
    }
    append(node, children);
    return node;
  }

  function append(node, children) {
    if (children === null || children === undefined) return;
    if (Array.isArray(children)) {
      children.forEach(function (child) {
        append(node, child);
      });
      return;
    }
    if (children instanceof Node) node.appendChild(children);
    else node.appendChild(document.createTextNode(String(children)));
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function stat(label, value, note, primary) {
    return el('div', { class: primary ? 'stat stat-primary' : 'stat' }, [
      el('div', { class: 'stat-label', text: label }),
      el('div', { class: 'stat-value', text: value }),
      note ? el('div', { class: 'stat-note', text: note }) : null,
    ]);
  }

  function sectionHead(title, note, actions) {
    return el('div', { class: 'section-head' }, [
      el('div', {}, [
        el('h2', { class: 'section-title', text: title }),
        note ? el('p', { class: 'section-note', text: note }) : null,
      ]),
      actions ? el('div', { class: 'section-actions' }, actions) : null,
    ]);
  }

  function progressBar(percent, label, indeterminate) {
    var fill = percent === null ? 0 : percent;
    var attrs = {
      class: 'bar' + (indeterminate ? ' is-indeterminate' : percent === null ? ' is-pending' : ''),
      role: 'progressbar',
      'aria-label': label,
      'aria-valuemin': '0',
      'aria-valuemax': '100',
    };
    if (indeterminate) attrs['aria-valuetext'] = I.t('progress.indeterminate');
    else attrs['aria-valuenow'] = percent === null ? '0' : String(Math.round(percent));
    return el(
      'div',
      attrs,
      el('span', { style: indeterminate ? null : { width: fill + '%' } }),
    );
  }

  function allocatedText(value, usage) {
    if (!usage.unmeasuredFiles) return F.bytesText(value);
    return I.t('usage.atLeast', F.bytesText(usage.knownAllocatedBytes), F.countText(usage.unmeasuredFiles), usage.unmeasuredFiles);
  }

  function renderTotals(summary, selectedVolumeId) {
    var volume = summary.volumes.find(function (entry) { return entry.id === selectedVolumeId; });
    var usage = volume || summary.totals;
    var allocated = volume ? volume.appAllocatedBytes : usage.allocatedBytes;
    var logical = volume ? volume.appLogicalBytes : usage.logicalBytes;
    var scope = volume ? I.t('totals.thisApp', volume.id) : I.t('totals.volumes', F.countText(usage.volumeCount), usage.volumeCount);
    var disk = volume && volume.totalBytes !== null && volume.freeBytes !== null
      ? I.t('totals.volumeFree', F.bytesText(volume.freeBytes), F.bytesText(volume.totalBytes))
      : null;
    return el('div', { class: 'totals' }, [
      stat(I.t('column.diskUsage'), allocatedText(allocated, usage), scope, true),
      stat(I.t('column.fileSize'), F.bytesText(logical), I.t('count.files', F.countText(usage.fileCount), usage.fileCount)),
      disk ? el('p', { class: 'section-note volume-capacity', text: disk }) : null,
    ]);
  }

  function renderVolumes(summary, onVolume) {
    var items = [{ id: '', label: I.t('volumes.all') }].concat(summary.volumes.map(function (volume) {
      return { id: volume.id, label: volume.id + ' (' + allocatedText(volume.appAllocatedBytes, volume) + ')' };
    }));
    return el('div', { class: 'volume-pills', role: 'group', 'aria-label': I.t('volumes.label') }, items.map(function (item) {
      return el('button', {
        class: 'volume-pill',
        type: 'button',
        dataset: { volume: item.id },
        'aria-pressed': String(!item.id),
        text: item.label,
        onClick: function () { onVolume(item.id); },
      });
    }));
  }

  function categoryColor(id) {
    if (['worktree', 'git'].includes(id)) return 'var(--cat-worktree)';
    if (['transcript', 'native-session', 'session'].includes(id)) return 'var(--cat-native)';
    if (['work', 'archive', 'recovery', 'export'].includes(id)) return 'var(--cat-work)';
    if (['database', 'plugin'].includes(id)) return 'var(--cat-database)';
    if (id === 'attachment') return 'var(--cat-attachment)';
    return 'var(--cat-cache)';
  }

  function categoryDot(id) {
    var dot = el('span', { class: 'capacity-dot', 'aria-hidden': 'true' });
    dot.style.setProperty('--category-color', categoryColor(id));
    return dot;
  }

  function renderCategories(summary, handlers) {
    var categories = summary.categories;
    var measured = function (category) { return category.allocatedBytes ?? category.knownAllocatedBytes ?? 0; };
    var total = categories.reduce(function (sum, category) { return sum + measured(category); }, 0);
    var caption = total ? I.t('capacity.caption') : I.t('capacity.captionEmpty');
    var readout = el('p', { class: 'capacity-readout', text: caption });
    var segments = [];
    var legend = categories.map(function (category) {
      var bytes = measured(category);
      var usage = allocatedText(category.allocatedBytes, category);
      var share = F.percent(bytes, total);
      var amount = usage + (share === null ? '' : ' · ' + F.percentText(bytes, total));
      var reclaimable = category.reclaimableBytes === null && category.retention === 'protected'
        ? I.t('retain.protected') : F.bytesText(category.reclaimableBytes);
      var reading = I.t('capacity.reading', category.label, amount, reclaimable);
      var attrs = {
        type: 'button',
        dataset: { category: category.id },
        'aria-pressed': 'false',
        'aria-label': reading,
        onPointerenter: function () { readout.textContent = reading; },
        onPointerleave: function (event) {
          if (document.activeElement !== event.currentTarget) readout.textContent = caption;
        },
        onFocus: function () { readout.textContent = reading; },
        onBlur: function (event) {
          if (!event.currentTarget.matches(':hover')) readout.textContent = caption;
        },
        onClick: function () { handlers.onCategory(category.id); },
      };
      if (share > 0) {
        var segment = el('button', { ...attrs, class: 'capacity-segment', style: { width: share + '%' } });
        segment.style.setProperty('--category-color', categoryColor(category.id));
        segments.push(segment);
      }
      return el('button', { ...attrs, class: 'capacity-chip' }, [
        categoryDot(category.id),
        el('span', { class: 'capacity-label', text: category.label }),
        el('span', { class: 'capacity-amount num', text: amount }),
      ]);
    });
    return el('div', {}, [
      readout,
      el('div', { class: 'capacity-stack', role: 'group', 'aria-label': I.t('capacity.stack') }, segments),
      el('div', { class: 'capacity-legend', role: 'group', 'aria-label': I.t('filter.byCategory') }, legend),
    ]);
  }

  function renderCategoryFilters(categories, onCategory) {
    return el('div', { class: 'category-pills', role: 'group', 'aria-label': I.t('filter.filesByCategory') },
      [{ id: '', label: I.t('categories.all') }, ...categories].map(function (category) {
        return el('button', {
          class: 'category-chip',
          type: 'button',
          dataset: { category: category.id },
          'aria-pressed': String(!category.id),
          onClick: function () { onCategory(category.id); },
        }, [category.id ? categoryDot(category.id) : null, category.label]);
      }));
  }

  function renderWorktrees(page, handlers) {
    if (!page) return el('div', { class: 'table-loading', text: I.t('worktrees.loading') });
    if (page.unavailable) {
      return el('div', { class: 'table-empty' }, [
        el('p', { text: I.t('worktrees.unavailable') }),
      ]);
    }
    if (page.rows.length === 0) {
      return el('div', { class: 'table-empty' }, [
        el('p', { text: handlers.filtered ? I.t('worktrees.noMatch') : I.t('worktrees.none') }),
        handlers.filtered
          ? el('button', { class: 'btn ghost', type: 'button', text: I.t('filter.clear'), onClick: handlers.onClearFilters })
          : null,
      ]);
    }
    var rows = page.rows.map(function (row) {
      var cells = [
        el('td', { class: 'path-cell' }, [
          el('span', { class: 'path-text', title: row.path, text: row.path }),
          el('span', { class: 'row-flag', text: I.t('worktrees.directory') }),
        ]),
        el('td', { class: 'mono', text: row.volumeId }),
        el('td', { class: 'num usage', text: F.bytesText(row.allocatedBytes) }),
        el('td', { class: 'num', text: F.bytesText(row.logicalBytes) }),
        el('td', { class: 'num', text: F.countText(row.fileCount) }),
        el('td', { class: 'source-cell' }, [
          el('span', { class: 'source-label', text: M.sourceLabel(row.source) }),
          row.source.id ? el('span', { class: 'source-id', text: row.source.id }) : null,
        ]),
      ];
      return el(
        'tr',
        {
          class: 'file-row worktree-row',
          tabindex: '0',
          'aria-label': I.t('worktrees.open', row.path),
          onClick: function () {
            handlers.onDirectory(row);
          },
          onKeydown: function (event) {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              handlers.onDirectory(row);
            }
          },
        },
        cells,
      );
    });
    return el('div', { class: 'table-wrap' }, [
      el('table', { class: 'data-table worktree-table' }, [
        el('caption', { class: 'sr-only', text: I.t('worktrees.caption') }),
        el('thead', {}, el('tr', {}, [
          el('th', { scope: 'col', text: I.t('column.worktreeDirectory') }),
          el('th', { scope: 'col', text: I.t('column.volume') }),
          el('th', { scope: 'col', class: 'num usage', text: I.t('column.diskUsage'), 'aria-sort': 'descending' }),
          el('th', { scope: 'col', class: 'num', text: I.t('column.fileSize') }),
          el('th', { scope: 'col', class: 'num', text: I.t('column.files'), title: I.t('column.filesHint') }),
          el('th', { scope: 'col', text: I.t('column.source') }),
        ])),
        el('tbody', {}, rows),
      ]),
    ]);
  }

  function renderFiles(page, handlers) {
    if (!page) return el('div', { class: 'table-loading', text: I.t('files.loading') });
    if (page.rows.length === 0) {
      return el('div', { class: 'table-empty' }, [
        el('p', { text: handlers.filtered ? I.t('files.noMatch') : I.t('files.none') }),
        handlers.filtered
          ? el('button', { class: 'btn ghost', type: 'button', text: I.t('filter.clear'), onClick: handlers.onClearFilters })
          : null,
      ]);
    }
    var showModified = page.rows.some(function (row) {
      return row.modifiedAt !== null;
    });
    var headers = [
      el('th', { scope: 'col', text: I.t('column.type') }),
      el('th', { scope: 'col', text: I.t('column.path') }),
      el('th', { scope: 'col', text: I.t('column.worktree') }),
      el('th', { scope: 'col', text: I.t('column.category') }),
      el('th', { scope: 'col', text: I.t('column.source') }),
      el('th', { scope: 'col', text: I.t('column.volume') }),
      el('th', { scope: 'col', class: 'num usage', text: I.t('column.diskUsage'), 'aria-sort': 'descending' }),
      el('th', { scope: 'col', class: 'num', text: I.t('column.fileSize') }),
    ];
    if (showModified) headers.push(el('th', { scope: 'col', text: I.t('column.modified') }));
    var rows = page.rows.map(function (row) {
      var flag = row.flags.length > 0 ? row.flags[0] : null;
      var type = M.fileType(row.path);
      var cells = [
        el('td', {}, el('span', {
          class: 'tag type-tag type-' + type.id,
          title: type.note ? type.label + ' · ' + type.note : type.label,
          text: type.label,
        })),
        el('td', { class: 'path-cell' }, [
          el('span', { class: 'path-text', title: row.path, text: row.path }),
          flag
            ? el('span', {
                class: 'row-flag',
                title: row.flags.map(M.flagLabel).join(I.t('list.separator')),
                text: M.flagLabel(flag),
              })
            : null,
        ]),
        el('td', { class: 'worktree-cell' }, row.worktreePath
          ? el('span', {
              class: 'worktree-label',
              title: row.worktreePath,
              text: M.worktreeName(row.worktreePath),
            })
          : el('span', { class: 'muted', text: '—' })),
        el('td', {}, el('span', { class: 'tag', text: M.categoryLabel(row.category) })),
        el('td', { class: 'source-cell' }, [
          el('span', { class: 'source-label', text: M.sourceLabel(row.source) }),
          row.source.id ? el('span', { class: 'source-id', text: row.source.id }) : null,
        ]),
        el('td', { class: 'mono', text: row.volumeId }),
        el('td', { class: 'num usage', text: F.bytesText(row.allocatedBytes) }),
        el('td', { class: 'num', text: F.bytesText(row.logicalBytes) }),
      ];
      if (showModified) {
        cells.push(el('td', { class: 'muted nowrap', text: F.dateText(row.modifiedAt) }));
      }
      return el(
        'tr',
        {
          class: 'file-row',
          tabindex: '0',
          'aria-label': row.path,
          onClick: function (event) {
            handlers.onRow(row, event.currentTarget);
          },
          onKeydown: function (event) {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              handlers.onRow(row, event.currentTarget);
            }
          },
        },
        cells,
      );
    });
    return el('div', { class: 'table-wrap' }, [
      el('table', { class: 'data-table file-table' }, [
        el('caption', { class: 'sr-only', text: I.t('files.caption') }),
        el('thead', {}, el('tr', {}, headers)),
        el('tbody', {}, rows),
      ]),
    ]);
  }

  function renderPager(page, handlers) {
    if (!page || page.totalMatched === 0) return null;
    var offset = handlers.offset || 0;
    var start = offset + 1;
    var end = offset + page.rows.length;
    return el('div', { class: 'pager' }, [
      el('span', {
        class: 'pager-text',
        text: I.t('pager.range', F.countText(start), F.countText(end)) +
          (page.totalMatched === null ? '' : I.t('pager.total', F.countText(page.totalMatched), page.totalMatched)),
      }),
      el('div', { class: 'pager-actions' }, [
        el('button', {
          class: 'btn secondary',
          type: 'button',
          text: I.t('pager.previous'),
          disabled: offset === 0 || handlers.busy,
          onClick: handlers.onPrev,
        }),
        el('button', {
          class: 'btn secondary',
          type: 'button',
          text: I.t('pager.next'),
          disabled: page.nextOffset === null || page.nextOffset === undefined || handlers.busy,
          onClick: handlers.onNext,
        }),
      ]),
    ]);
  }

  function renderUnscanned(summary) {
    if (!summary.unscanned || summary.unscanned.length === 0) return null;
    var total = typeof summary.unscannedCount === 'number' ? summary.unscannedCount : summary.unscanned.length;
    var groups = new Map();
    for (var row of summary.unscanned) {
      var code = row.reasonCode || 'unknown';
      var group = groups.get(code);
      if (!group) {
        group = { code: code, label: M.omissionReason(code), rows: [] };
        groups.set(code, group);
      }
      group.rows.push(row);
    }
    var priority = {
      'worktree-missing': 0,
      'worktree-marker-missing': 1,
      'worktree-unavailable': 2,
      'link-or-mount': 3,
    };
    var ordered = [...groups.values()].sort(function (left, right) {
      var a = priority[left.code] ?? 9;
      var b = priority[right.code] ?? 9;
      return a - b || left.label.localeCompare(right.label);
    });
    var hidden = Math.max(0, total - summary.unscanned.length);
    var groupRows = ordered.map(function (group) {
      return el('section', { class: 'omission-group' }, [
        el('div', { class: 'omission-group-head' }, [
          el('strong', { text: group.label }),
          el('span', { class: 'muted', text: I.t('unscanned.visible', F.countText(group.rows.length), group.rows.length) }),
        ]),
        group.code === 'link-or-mount'
          ? el('p', {
              class: 'omission-group-note',
              text: I.t('unscanned.linkNote'),
            })
          : null,
        ...group.rows.map(function (root) {
          return el('div', { class: 'fold-row' }, [
            el('div', { class: 'fold-path mono', title: root.path, text: root.path }),
            el('div', { class: 'fold-detail', text: root.reason }),
            el('div', {
              class: 'fold-side',
              text: root.affectedBytes === null ? I.t('unscanned.missedUnknown') : I.t('unscanned.missed', F.bytesText(root.affectedBytes)),
            }),
          ]);
        }),
      ]);
    });
    return el('details', { class: 'fold', open: false }, [
      el('summary', {}, [
        el('span', { text: I.t('unscanned.summary', F.countText(total), total) }),
        el('span', { class: 'fold-hint', text: I.t('unscanned.hint') }),
      ]),
      el('div', { class: 'fold-body' }, [
        el('div', { class: 'omission-summary' }, ordered.map(function (group) {
          return el('span', { class: 'omission-chip' }, [
            el('strong', { text: group.label }),
            el('span', { text: F.countText(group.rows.length) }),
          ]);
        })),
        ...groupRows,
        el('p', {
          class: 'fold-note',
          text: hidden > 0
            ? I.t('unscanned.partialNote', F.countText(summary.unscanned.length), F.countText(hidden), hidden)
            : I.t('unscanned.completeNote'),
        }),
      ]),
    ]);
  }

  function renderScope(summary, onSource) {
    if (!summary.roots || summary.roots.length === 0) return null;
    var total = typeof summary.rootsCount === 'number' ? summary.rootsCount : summary.roots.length;
    var rows = summary.roots.map(function (root) {
      return el('div', { class: 'fold-row' }, [
        onSource
          ? el('button', { class: 'btn ghost fold-path mono', type: 'button', title: root.path, text: root.path,
              onClick: function () { onSource(root); } })
          : el('div', { class: 'fold-path mono', title: root.path, text: root.path }),
        el('div', { class: 'fold-detail' }, [
          el('span', { class: 'tag', text: M.roleLabel(root.role) }),
          el('span', { class: 'fold-sep', text: '·' }),
          el('span', { text: M.categoryLabel(root.category) }),
        ]),
        el('div', {
          class: 'fold-side',
          text: root.pending ? I.t('scope.pending') : root.included
            ? I.t('scope.included') + (root.reason ? ' · ' + root.reason : '')
            : I.t('scope.excluded') + (root.reason ? ' · ' + root.reason : ''),
        }),
      ]);
    });
    var hidden = Math.max(0, total - summary.roots.length);
    return el('details', { class: 'fold', open: false }, [
      el('summary', {}, [
        el('span', { text: I.t('scope.summary', F.countText(total), total) }),
        el('span', { class: 'fold-hint', text: I.t('scope.registered') }),
      ]),
      el('div', { class: 'fold-body' }, [
        rows,
        hidden > 0
          ? el('p', { class: 'fold-note', text: I.t('scope.hidden', F.countText(hidden), hidden) })
          : null,
      ]),
    ]);
  }

  function renderProgress(scan, handlers) {
    var percent = M.scanProgressPercent(scan);
    var progress = scan.progress;
    var elapsed = scan.startedAt ? Math.max(0, Date.now() - scan.startedAt) : 0;
    var meta = progress.rootsTotal > 0
      ? [
          M.phaseLabel(progress.phase),
          I.t('progress.roots', F.countText(progress.rootsDone), F.countText(progress.rootsTotal), progress.rootsTotal),
          I.t('count.files', F.countText(progress.filesSeen), progress.filesSeen),
        ].join(' · ')
      : M.phaseLabel(progress.phase);
    meta += I.t('progress.elapsed', F.durationText(elapsed));
    var estimate = handlers.estimate || { text: I.t('progress.estimating'), detail: '' };
    return el('div', { class: 'progress-card', role: 'status' }, [
      el('div', { class: 'progress-head' }, [
        el('div', {}, [
          el('strong', { text: F.stateText(scan.state) }),
          el('span', { class: 'progress-meta', text: meta }),
        ]),
        handlers.onCancel
          ? el('button', {
              class: 'btn ghost',
              type: 'button',
              text: I.t('scan.stop'),
              disabled: scan.state !== 'queued' && scan.state !== 'scanning',
              onClick: handlers.onCancel,
            })
          : null,
      ]),
      progressBar(percent, I.t('progress.label'), percent === null || percent === 0),
      el('div', { class: 'progress-estimate' }, [
        el('strong', { text: estimate.text }),
        estimate.detail ? el('span', { text: estimate.detail }) : null,
      ]),
      progress.currentRoot
        ? el('div', { class: 'progress-current mono', title: progress.currentRoot, text: progress.currentRoot })
        : null,
      scan.error ? el('p', { class: 'progress-error', text: scan.error.message }) : null,
    ]);
  }

  function renderNotice(kind, text, action) {
    return el('div', { class: 'notice notice-' + kind, role: kind === 'danger' ? 'alert' : 'status' }, [
      el('span', { class: 'notice-dot', 'aria-hidden': 'true' }),
      el('span', { class: 'notice-text', text: text }),
      action
        ? el('button', {
            class: 'btn ghost',
            type: 'button',
            text: action.label,
            onClick: action.onClick,
          })
        : null,
    ]);
  }

  function renderEmpty(kind, options, handlers) {
    var content = {
      loading: {
        title: I.t('empty.loading.title'),
        body: I.t('empty.loading.body'),
        action: null,
      },
      unavailable: {
        title: I.t('empty.unavailable.title'),
        body: options.reason || I.t('empty.unavailable.body'),
        action: null,
      },
      idle: {
        title: I.t('empty.idle.title'),
        body: I.t('empty.idle.body'),
        action: null,
      },
      error: {
        title: I.t('empty.error.title'),
        body: options.reason || I.t('empty.error.body'),
        action: { label: I.t('action.retry'), onClick: handlers.onReload },
      },
    }[kind];
    var nodes = [el('h2', { class: 'empty-title', text: content.title }), el('p', { class: 'empty-body', text: content.body })];
    if (content.action) {
      nodes.push(
        el('button', {
          class: 'btn secondary',
          type: 'button',
          text: content.action.label,
          onClick: content.action.onClick,
        }),
      );
    }
    if (kind === 'unavailable') {
      nodes.push(el('p', { class: 'empty-note', text: I.t('empty.unavailable.note') }));
    }
    return el('div', { class: 'empty-state empty-' + kind }, nodes);
  }

  function renderDrawer(row, handlers) {
    if (!row) return null;
    var type = M.fileType(row.path);
    var flags = row.flags.map(function (flag) {
      return el('span', { class: 'tag', text: M.flagLabel(flag) });
    });
    return el('div', { class: 'drawer-card' }, [
      el('div', { class: 'drawer-head' }, [
        el('h2', { class: 'drawer-title', text: I.t('drawer.title') }),
        el('button', {
          class: 'btn ghost',
          type: 'button',
          text: I.t('drawer.close'),
          onClick: handlers.onClose,
        }),
      ]),
      el('div', { class: 'drawer-body' }, [
        el('div', { class: 'drawer-path mono', text: row.path }),
        el('div', { class: 'drawer-actions' }, [
          el('button', {
            class: 'btn secondary',
            type: 'button',
            text: I.t('drawer.copy'),
            onClick: function () {
              handlers.onCopy(row.path);
            },
          }),
        ]),
        el('dl', { class: 'detail-list' }, [
          detail(I.t('column.type'), type.note ? type.label + ' · ' + type.note : type.label),
          detail(I.t('column.worktree'), row.worktreePath || I.t('drawer.notInWorktree')),
          detail(I.t('column.category'), M.categoryLabel(row.category)),
          detail(I.t('column.source'), M.sourceLabel(row.source)),
          detail(I.t('drawer.sourceId'), row.source.id || I.t('drawer.notProvided')),
          detail(I.t('column.volume'), row.volumeId),
          detail(I.t('column.diskUsage'), F.bytesText(row.allocatedBytes)),
          detail(I.t('column.fileSize'), F.bytesText(row.logicalBytes)),
          detail(I.t('column.modified'), F.dateText(row.modifiedAt)),
          detail(I.t('drawer.retention'), M.retainLabel(row.retention)),
        ]),
        flags.length > 0
          ? el('div', { class: 'drawer-flags' }, [el('div', { class: 'detail-label', text: I.t('drawer.flags') }), el('div', {}, flags)])
          : null,
        el('p', { class: 'drawer-note', text: I.t('drawer.note') }),
      ]),
    ]);
  }

  function detail(label, value) {
    return el('div', { class: 'detail-row' }, [
      el('dt', { class: 'detail-label', text: label }),
      el('dd', { class: 'detail-value', text: value }),
    ]);
  }

  window.SGRender = {
    el: el,
    clear: clear,
    renderTotals: renderTotals,
    allocatedText: allocatedText,
    renderVolumes: renderVolumes,
    renderCategories: renderCategories,
    renderCategoryFilters: renderCategoryFilters,
    renderWorktrees: renderWorktrees,
    renderFiles: renderFiles,
    renderPager: renderPager,
    renderUnscanned: renderUnscanned,
    renderScope: renderScope,
    renderProgress: renderProgress,
    renderNotice: renderNotice,
    renderEmpty: renderEmpty,
    renderDrawer: renderDrawer,
  };
})();
