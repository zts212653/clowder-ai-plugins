(function () {
  'use strict';
  var section = document.getElementById('retention');
  var status = document.getElementById('retention-status');
  var rows = document.getElementById('retention-items');
  var refresh = document.getElementById('retention-refresh');
  var policy = document.getElementById('worktree-policy-preview');
  var policyStatus = document.getElementById('worktree-policy-status');
  var policyResults = document.getElementById('worktree-policy-results');
  var policySettings = document.getElementById('worktree-policy-settings');
  var auto = document.getElementById('worktree-policy-auto');
  var promptManual = document.getElementById('worktree-policy-prompt');
  var retain = document.getElementById('worktree-retain');
  var savePolicy = document.getElementById('worktree-policy-save');
  var policySummary = document.getElementById('governance-policy-summary');
  var isolationSummary = document.getElementById('governance-isolation-summary');
  var policyRevision = null;
  var previewedRetain = null;
  var savedPolicyLoaded = false;
  var manualConfirmation = true;
  var dialog = document.getElementById('retention-confirm');
  var pending = null;
  var busy = false;
  function element(tag, text, cls) {
    var node = document.createElement(tag);
    node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function reason(code) {
    var messages = {
      'original-path-occupied': '原路径已有文件或目录，工位仍在隔离区。',
      'owner-protected': '会话已置顶、正在工作或归属已变更，工位已保留。',
      'in-use': '仍有进程在使用这个工位。',
      'in-quarantine': '恢复期尚未结束。',
      'merge-unverified': '暂时无法核实已合入官方目标分支，工位已保留。',
      'item-unavailable': '这个工位已处理，或当前账号无法访问。',
      'changed-in-quarantine': '隔离后文件或提交有变化，工位已保留。',
      'preserved-git-state': '工位中仍有需要保护的 Git 状态或文件。',
      'idle-unknown': '无法核实工位的最近活动，请保留并核验。',
    };
    return messages[code] || '暂时无法确认可以处理这个工位。请稍后刷新。';
  }
  function setBusy(value) {
    busy = value;
    refresh.disabled = value;
    rows.inert = value;
    section.setAttribute('aria-busy', String(value));
  }
  function render(items) {
    rows.replaceChildren();
    var eligible = items.filter(function (item) { return Date.now() >= Date.parse(item.purgeAfter); }).length;
    isolationSummary.textContent = items.length + ' 个隔离工位 · ' + eligible + ' 项可永久清理';
    items.forEach(function (item) {
      var row = element('li', '', 'retention-row');
      var copy = element('div', '');
      copy.append(
        element('strong', item.name),
        element('div', item.originalPath, 'retention-path'),
      );
      var until = new Date(item.purgeAfter);
      copy.append(
        element(
          'small',
          '隔离于 ' +
            new Date(item.quarantinedAt).toLocaleDateString() +
            ' · 可确认清理日期 ' +
            until.toLocaleDateString(),
          'section-note',
        ),
      );
      var days = Math.min(14, Math.max(0, Math.floor((Date.now() - Date.parse(item.quarantinedAt)) / 86400000)));
      var progress = element('progress', '', 'retention-progress');
      progress.max = 14;
      progress.value = days;
      progress.setAttribute('aria-label', '冷静期 ' + days + ' / 14 天');
      copy.append(progress, element('small', days + ' / 14 天', 'section-note'));
      var actions = element('div', '', 'head-actions');
      var restore = element('button', '恢复到原处', 'btn secondary');
      restore.type = 'button';
      restore.onclick = function () {
        void act(item, 'restore');
      };
      var purge = element('button', '永久清理…', 'btn secondary danger-text');
      purge.type = 'button';
      purge.disabled = Date.now() < until.getTime();
      purge.onclick = function () {
        if (busy) return;
        pending = item;
        document.getElementById('retention-target').textContent =
          item.originalPath;
        dialog.showModal();
      };
      actions.append(restore, purge);
      row.append(copy, actions);
      rows.append(row);
    });
  }
  async function load(message) {
    setBusy(true);
    try {
      var result = await window.SGBridge.request('GET', 'retention');
      if (result.state === 'unavailable') {
        render([]);
        isolationSummary.textContent = '当前宿主未提供隔离工位';
        status.textContent = '当前宿主尚未提供工位隔离操作。';
        return;
      }
      if (!Array.isArray(result.items)) throw new Error('invalid response');
      render(result.items);
      status.textContent =
        message ||
        (result.items.length
          ? '共 ' + result.items.length + ' 个工位。'
          : '当前账号没有隔离中的工位。');
    } catch {
      render([]);
      isolationSummary.textContent = '隔离工位读取失败';
      status.textContent = '暂时无法读取隔离工位，请刷新重试。';
    } finally {
      setBusy(false);
    }
  }
  async function act(item, action) {
    if (busy) return;
    setBusy(true);
    status.textContent = '正在核对工位状态…';
    try {
      var data = { action: action, id: item.id };
      if (action === 'purge') data.confirmItemId = item.id;
      var result = await window.SGBridge.request('POST', 'retention', data);
      var message =
        result.state === 'restored'
          ? '已恢复到 ' + item.originalPath
          : result.state === 'purged'
            ? '已永久清理 ' + item.name + '。'
            : reason(result.reason);
      await load(message);
    } catch {
      await load('未收到操作回执，请核对当前隔离清单。');
    }
  }
  refresh.onclick = function () {
    void load();
  };
  window.SGBridge.bindFormAction(policy, async function () {
    var button = policy.querySelector('button');
    var count = retain.valueAsNumber;
    previewedRetain = null;
    button.disabled = true;
    policyStatus.textContent = '正在核对归属、活动与 Git 记录…';
    policyResults.replaceChildren();
    try {
      var result = await window.SGBridge.request('POST', 'retention', { action: 'preview', retain: count });
      if (!Array.isArray(result.projects)) {
        policyStatus.textContent = '当前宿主尚未提供工位预演。';
        return;
      }
      previewedRetain = count;
      var labels = { keep: '保留', isolate: '建议隔离', verify: '待核验', missing: '登记缺失' };
      var explanations = { 'retained-by-count': '在项目保留数内', 'merged-idle': '已合入且空闲', 'shared-worktree': '存在其他会话引用',
        'recently-active': '七天内有活动', 'owner-pinned': '会话已置顶', 'active-task': '会话仍在运行', 'worktree-missing': '原路径不存在' };
      var activityLabels = new Map([['checkout', 'Git 或工位目录活动'], ['worktree-file', '工位文件写入'], ['conversation', '会话活动']]);
      result.projects.forEach(function (project) {
        var group = element('section', '');
        group.append(element('h3', project.projectPath, 'section-title'));
        var items = element('ul', '', 'retention-list');
        project.decisions.forEach(function (row) {
          var item = element('li', '', 'retention-row');
          var label = labels[row.decision] + ' · ' + row.name;
          var notes = explanations[row.reason] || reason(row.reason);
          var copy = element('div', '');
          copy.append(element('strong', label), element('div', notes), element('div', row.path, 'retention-path'));
          var activityLabel = activityLabels.get(row.activitySource);
          if (activityLabel && Number.isFinite(row.lastActivityAt)) {
            copy.append(element('div', activityLabel + ' · ' + new Date(row.lastActivityAt).toLocaleString('zh-CN')));
          }
          item.append(copy);
          if (row.isolationId) {
            var isolate = element('button', '隔离', 'btn secondary');
            isolate.type = 'button';
            isolate.onclick = async function () {
              if (manualConfirmation && !await window.SGBridge.confirm('隔离「' + row.name + '」？可以恢复到原路径。')) return;
              isolate.disabled = true;
              try {
                var receipt = await window.SGBridge.request('POST', 'worktree-policy', {
                  action: 'isolate', itemId: row.isolationId, confirmItemId: row.isolationId,
                });
                policyStatus.textContent = receipt.state === 'isolated'
                  ? '已隔离，可在「我的隔离工位」恢复。'
                  : receipt.reason === 'preview-required' ? '请刷新预演后再试。' : reason(receipt.reason);
                if (receipt.state === 'isolated') {
                  item.remove();
                  if (!busy) void load();
                }
              } catch {
                policyStatus.textContent = '未收到隔离回执，请核对隔离清单。';
              } finally {
                isolate.disabled = false;
              }
            };
            item.append(isolate);
          }
          items.append(item);
        });
        group.append(items);
        policyResults.append(group);
      });
      policyStatus.textContent = result.projects.length ? '预演完成。' : '暂无具备登记的项目工位。';
    } catch {
      policyStatus.textContent = '工位预演暂不可用，请稍后重试。';
    } finally {
      button.disabled = false;
    }
  });
  async function loadPolicy() {
    if (savedPolicyLoaded) return;
    savedPolicyLoaded = true;
    try {
      var config = await window.SGBridge.request('POST', 'worktree-policy', { action: 'policy' });
      if (!config.value) {
        savedPolicyLoaded = false;
        policySummary.textContent = '当前宿主未提供保留策略设置';
        return;
      }
      policyRevision = config.revision;
      retain.value = config.value.retain;
      auto.checked = config.value.automatic;
      promptManual.checked = config.value.promptManual;
      manualConfirmation = config.value.promptManual;
      policySummary.textContent = '每项目保留 ' + config.value.retain + ' 个 · ' + (config.value.automatic ? '自动隔离已启用' : '仅手动隔离');
      policySettings.hidden = false;
    } catch {
      savedPolicyLoaded = false;
      policyStatus.textContent = '暂时无法读取工位设置。';
    }
  }
  savePolicy.onclick = async function () {
    if (!policy.reportValidity()) return;
    if (auto.checked && retain.valueAsNumber !== previewedRetain) {
      policyStatus.textContent = '请先预演当前保留数，再启用自动隔离。';
      return;
    }
    savePolicy.disabled = true;
    try {
      var config = await window.SGBridge.request('POST', 'worktree-policy', {
        action: 'save-policy', expectedRevision: policyRevision,
        value: { retain: retain.valueAsNumber, automatic: auto.checked, promptManual: promptManual.checked },
      });
      if (config.value) {
        policyRevision = config.revision;
        manualConfirmation = config.value.promptManual;
        policySummary.textContent = '每项目保留 ' + config.value.retain + ' 个 · ' + (config.value.automatic ? '自动隔离已启用' : '仅手动隔离');
        policyStatus.textContent = config.value.automatic ? '自动隔离已启用。' : '已保存，自动隔离关闭。';
      } else if (config.reason === 'preview-required') {
        previewedRetain = null;
        policyStatus.textContent = '请先预演当前保留数，再启用自动隔离。';
      } else if (config.reason === 'policy-changed') {
        savedPolicyLoaded = false;
        policyStatus.textContent = '另一处已更改设置，请重新打开预演。';
      } else {
        policyStatus.textContent = '暂时无法保存工位设置。';
      }
    } catch {
      policyStatus.textContent = '暂时无法保存工位设置。';
    } finally {
      savePolicy.disabled = false;
    }
  };
  dialog.addEventListener('close', function () {
    var item = pending;
    pending = null;
    if (dialog.returnValue === 'purge' && item) void act(item, 'purge');
    dialog.returnValue = '';
  });
  window.SGRetention = {
    loadPolicy: loadPolicy,
    refresh: function () { if (!busy) void load(); },
  };
})();
