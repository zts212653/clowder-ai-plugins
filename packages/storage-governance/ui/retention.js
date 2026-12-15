(function () {
  'use strict';
  var I = window.SGI18n;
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
    return I.label('retention.reason.', code, I.t('retention.unconfirmed'));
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
    isolationSummary.textContent = I.t('isolation.count', items.length, eligible);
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
          I.t('isolation.dates', new Date(item.quarantinedAt).toLocaleDateString(I.locale), until.toLocaleDateString(I.locale)),
          'section-note',
        ),
      );
      var days = Math.min(14, Math.max(0, Math.floor((Date.now() - Date.parse(item.quarantinedAt)) / 86400000)));
      var progress = element('progress', '', 'retention-progress');
      progress.max = 14;
      progress.value = days;
      progress.setAttribute('aria-label', I.t('isolation.waitingLabel', days));
      copy.append(progress, element('small', I.t('isolation.waiting', days), 'section-note'));
      var actions = element('div', '', 'head-actions');
      var restore = element('button', I.t('isolation.restore'), 'btn secondary');
      restore.type = 'button';
      restore.onclick = function () {
        void act(item, 'restore');
      };
      var purge = element('button', I.t('isolation.purge'), 'btn secondary danger-text');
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
        isolationSummary.textContent = I.t('isolation.unavailableSummary');
        status.textContent = I.t('isolation.unavailable');
        return;
      }
      if (!Array.isArray(result.items)) throw new Error('invalid response');
      render(result.items);
      status.textContent =
        message ||
        (result.items.length
          ? I.t('isolation.total', result.items.length)
          : I.t('isolation.empty'));
    } catch {
      render([]);
      isolationSummary.textContent = I.t('isolation.failedSummary');
      status.textContent = I.t('isolation.failed');
    } finally {
      setBusy(false);
    }
  }
  async function act(item, action) {
    if (busy) return;
    setBusy(true);
    status.textContent = I.t('isolation.checking');
    try {
      var data = { action: action, id: item.id };
      if (action === 'purge') data.confirmItemId = item.id;
      var result = await window.SGBridge.request('POST', 'retention', data);
      var message =
        result.state === 'restored'
          ? I.t('isolation.restored', item.originalPath)
          : result.state === 'purged'
            ? I.t('isolation.purged', item.name)
            : reason(result.reason);
      await load(message);
    } catch {
      await load(I.t('isolation.noReceipt'));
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
    policyStatus.textContent = I.t('policy.checking');
    policyResults.replaceChildren();
    try {
      var result = await window.SGBridge.request('POST', 'retention', { action: 'preview', retain: count });
      if (!Array.isArray(result.projects)) {
        policyStatus.textContent = I.t('policy.previewUnavailable');
        return;
      }
      previewedRetain = count;
      result.projects.forEach(function (project) {
        var group = element('section', '');
        group.append(element('h3', project.projectPath, 'section-title'));
        var items = element('ul', '', 'retention-list');
        project.decisions.forEach(function (row) {
          var item = element('li', '', 'retention-row');
          var label = I.label('policy.decision.', row.decision) + ' · ' + row.name;
          var notes = I.label('policy.explain.', row.reason, reason(row.reason));
          var copy = element('div', '');
          copy.append(element('strong', label), element('div', notes), element('div', row.path, 'retention-path'));
          var activityLabel = I.label('policy.activity.', row.activitySource, '');
          if (activityLabel && Number.isFinite(row.lastActivityAt)) {
            copy.append(element('div', activityLabel + ' · ' + new Date(row.lastActivityAt).toLocaleString(I.locale)));
          }
          item.append(copy);
          if (row.isolationId) {
            var isolate = element('button', I.t('policy.isolate'), 'btn secondary');
            isolate.type = 'button';
            isolate.onclick = async function () {
              if (manualConfirmation && !await window.SGBridge.confirm(I.t('policy.isolateConfirm', row.name))) return;
              isolate.disabled = true;
              try {
                var receipt = await window.SGBridge.request('POST', 'worktree-policy', {
                  action: 'isolate', itemId: row.isolationId, confirmItemId: row.isolationId,
                });
                policyStatus.textContent = receipt.state === 'isolated'
                  ? I.t('policy.isolated')
                  : receipt.reason === 'preview-required' ? I.t('policy.previewRequired') : reason(receipt.reason);
                if (receipt.state === 'isolated') {
                  item.remove();
                  if (!busy) void load();
                }
              } catch {
                policyStatus.textContent = I.t('policy.noReceipt');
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
      policyStatus.textContent = result.projects.length ? I.t('policy.previewDone') : I.t('policy.noProjects');
    } catch {
      policyStatus.textContent = I.t('policy.previewFailed');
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
        policySummary.textContent = I.t('policy.unavailableSummary');
        return;
      }
      policyRevision = config.revision;
      retain.value = config.value.retain;
      auto.checked = config.value.automatic;
      promptManual.checked = config.value.promptManual;
      manualConfirmation = config.value.promptManual;
      policySummary.textContent = I.t('policy.summary', config.value.retain, config.value.automatic);
      policySettings.hidden = false;
    } catch {
      savedPolicyLoaded = false;
      policyStatus.textContent = I.t('policy.readFailed');
    }
  }
  savePolicy.onclick = async function () {
    if (!policy.reportValidity()) return;
    if (auto.checked && retain.valueAsNumber !== previewedRetain) {
      policyStatus.textContent = I.t('policy.previewFirst');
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
        policySummary.textContent = I.t('policy.summary', config.value.retain, config.value.automatic);
        policyStatus.textContent = config.value.automatic ? I.t('policy.automaticOn') : I.t('policy.savedManual');
      } else if (config.reason === 'preview-required') {
        previewedRetain = null;
        policyStatus.textContent = I.t('policy.previewFirst');
      } else if (config.reason === 'policy-changed') {
        savedPolicyLoaded = false;
        policyStatus.textContent = I.t('policy.changed');
      } else {
        policyStatus.textContent = I.t('policy.saveFailed');
      }
    } catch {
      policyStatus.textContent = I.t('policy.saveFailed');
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
