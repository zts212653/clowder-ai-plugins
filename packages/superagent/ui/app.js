(function () {
  'use strict';

  const bridge = window.SABridge;
  const $ = (id) => document.getElementById(id);
  const groupLabels = { need: '等你处理', blocked: '卡住了', waiting: '等外部' };
  const statusLabels = { setup: '尚未配置', error: '跟进中断', paused: '已暂停', listening: '正在值守' };
  const readOnlyModes = { observe: '仅观察', paused: '值守策略已暂停' };
  let snapshot;
  let selection = 0;
  let refreshSequence = 0;
  let lastFocus;
  let drawerBack;
  let submitting = false;
  let board;
  let policy;
  const rendered = new Map();

  function node(tag, className, content) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== undefined) element.textContent = content;
    return element;
  }

  function timeLabel(ms) {
    return new Date(ms).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function notice(message, error = false) {
    const slot = $('notice');
    slot.hidden = !message;
    slot.textContent = message;
    slot.classList.toggle('error', error);
  }

  async function run(button, action, reportError = (message) => notice(message, true)) {
    if (button.disabled) return;
    const composer = button.id === 'composer-send';
    if (composer) submitting = true;
    button.disabled = true;
    notice('');
    try {
      await action();
    } catch (error) {
      reportError(error.message);
    } finally {
      if (composer) {
        submitting = false;
        setComposer();
      } else button.disabled = false;
    }
  }

  function button(label, action, className = 'btn ghost') {
    const element = node('button', className, label);
    element.type = 'button';
    element.addEventListener('click', () => void run(element, () => action(element)));
    return element;
  }

  function field(label, input) {
    const wrapper = node('label', 'field');
    wrapper.append(node('span', 'field-label', label), input);
    return wrapper;
  }

  function select(options, value) {
    const input = node('select', 'input');
    options.forEach(([key, label]) => input.append(Object.assign(node('option', '', label), { value: key })));
    input.value = value;
    return input;
  }

  function formActions(form, label, submit, cancel) {
    const actions = node('div', 'btn-row');
    const control = Object.assign(node('button', 'btn primary', label), { type: 'submit' });
    const error = node('p', 'hint error');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    actions.append(control);
    if (cancel) actions.append(button('取消', cancel));
    form.append(error, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      error.hidden = true;
      void run(control, submit, (message) => {
        error.textContent = message;
        error.hidden = false;
      });
    });
  }

  async function copyThread(link) {
    await bridge.copy(link);
    notice('已复制原会话链接。');
  }

  function groupOf(kind) {
    if (kind === 'external') return 'waiting';
    if (kind === 'member') return 'blocked';
    return 'need';
  }

  function row(group, title, note, action, selected) {
    const element = button('', action, 'rail-row');
    element.classList.toggle('is-active', selected);
    if (selected) element.setAttribute('aria-current', 'true');
    const label = node('span', 'rail-row-title');
    const dot = node('span', 'dot ' + group);
    dot.setAttribute('aria-hidden', 'true');
    label.append(dot, title);
    element.append(label, node('span', 'rail-row-note', note));
    return element;
  }

  function renderRail() {
    const groups = { need: [], blocked: [], waiting: [] };
    snapshot.blockers.forEach((item) => groups[groupOf(item.kind)].push({ blocker: item }));
    snapshot.reviews.forEach((item) => groups.need.push({ review: item }));
    snapshot.artifactReviews?.forEach((item) => groups.need.push({ artifact: item }));
    snapshot.proposals.forEach((item) => groups.need.push({ proposal: item }));
    const rail = $('rail');
    rail.replaceChildren();
    for (const [group, items] of Object.entries(groups)) {
      if (!items.length) continue;
      const section = node('section', 'rail-group');
      section.append(node('h2', 'rail-group-head', groupLabels[group] + ' · ' + items.length));
      for (const item of items) {
        const spec = item.review || item.blocker || item.proposal || item.artifact;
        const inspect = (trigger) => item.review ? openReview(spec, trigger)
          : item.proposal ? openProposal(spec, trigger)
            : item.artifact ? board.showArtifact(spec, () => openPanel(spec.title, trigger)) : openBlocker(spec.id, trigger);
        const entry = node('div', 'rail-entry');
        const details = row(group, spec.title || spec.command,
          item.review || item.artifact ? '版本 ' + (spec.version || spec.revision) : spec.actionLabel || spec.summary,
          inspect,
          lastFocus?.dataset.entryId === spec.id);
        details.dataset.entryId = spec.id;
        entry.append(details);
        const actions = node('div', 'rail-actions');
        if (item.proposal) actions.append(button(spec.status === 'confirmed' ? '查看重试' : '查看建议', () => inspect(details)));
        else if (item.review || item.artifact) actions.append(button('审阅', () => inspect(details)));
        else {
          actions.append(button('详情', () => openBlocker(spec.id, details)));
          if (!$('composer').disabled) actions.append(button('追问', () =>
            draftMessage('reply', `关于「${spec.title}」（${spec.sourceRef}），我想了解：`)));
        }
        entry.append(actions);
        section.append(entry);
      }
      rail.append(section);
    }
    if (!rail.childElementCount) {
      rail.append(node('p', 'rail-group-empty', snapshot.status === 'setup'
        ? '请在插件设置里选择助手、执行成员和监听会话，再开始跟进。'
        : '当前没有需要你处理的事。'));
    }
  }

  function setComposer() {
    const readonly = readOnlyModes[snapshot?.policyMode];
    const enabled = !readonly && snapshot?.status === 'listening' && Boolean(snapshot.mainThreadId);
    $('composer').disabled = !enabled;
    $('composer-intent').disabled = !enabled;
    $('composer-send').disabled = !enabled || submitting;
    $('composer-hint').textContent = enabled
      ? '指令会先变成一张确认卡。'
      : readonly ? readonly + '。当前可以查看主题与作品。' : '开始跟进并建立助手会话后可发送。';
  }

  function renderMessages() {
    const chat = $('chat');
    chat.replaceChildren();
    if (!snapshot.messages.length) {
      chat.append(node('p', 'chat-empty', snapshot.mainThreadId ? '原会话暂时没有消息。' : '助手会话尚未建立。'));
      return;
    }
    for (const message of snapshot.messages) {
      const item = node('article', 'msg' + (message.kind === 'owner' ? ' is-owner' : ''));
      const author = node('p', 'msg-who');
      author.append(node('strong', '', message.from), node('span', '', timeLabel(message.at)));
      item.append(author, node('div', 'msg-body', message.text));
      chat.append(item);
    }
    chat.parentElement.scrollTop = chat.parentElement.scrollHeight;
  }

  function renderProposals() {
    const list = $('proposals');
    list.replaceChildren();
    for (const proposal of snapshot.proposals) {
      list.append(proposalCard(proposal));
    }
  }

  async function resolveProposal(proposal, drop = false) {
    await bridge.request({ op: drop ? 'drop_proposal' : 'confirm_proposal', id: proposal.id });
    if (lastFocus?.dataset.entryId === proposal.id) closeDrawer();
    notice(drop ? '已取消这条指令。' : '已转达，可在最近操作回执中核对。');
    await refresh();
  }

  function proposalCard(proposal) {
    const pending = proposal.status !== 'confirmed';
    const card = node('article', 'card recommendation');
    const actions = node('div', 'card-actions');
    actions.append(button(pending ? '确认执行' : '重试转达', () => resolveProposal(proposal), 'btn primary'));
    if (pending) actions.append(button('取消', () => resolveProposal(proposal, true)));
    card.append(node('h3', 'card-title', pending ? '待确认的指令' : '已确认，等待转达'),
      node('p', 'card-quote', proposal.command), node('p', 'card-note', proposal.summary), actions);
    return card;
  }

  function openProposal(proposal, trigger) {
    openDrawer('指令详情', trigger);
    $('drawer-body').append(proposalCard(proposal));
  }

  function renderReceipts() {
    const receipts = $('receipts');
    receipts.replaceChildren();
    for (const entry of snapshot.timeline.slice(0, 12)) {
      receipts.append(node('li', '', timeLabel(entry.at) + ' · ' + entry.summary));
    }
    $('timeline').hidden = !receipts.childElementCount;
  }

  function updateSection(key, data, draw) {
    const signature = JSON.stringify(data);
    if (rendered.get(key) === signature) return;
    rendered.set(key, signature);
    draw();
  }

  async function refresh() {
    const sequence = ++refreshSequence;
    try {
      const latest = await bridge.request({ op: 'snapshot' });
      if (sequence !== refreshSequence) return;
      snapshot = latest;
      $('rail-status').textContent = snapshot.detail ||
        (snapshot.checkedAt === null ? '尚未巡检' : '已核对 · ' + timeLabel(snapshot.checkedAt));
      $('commander-name').textContent = snapshot.name;
      const mode = snapshot.status === 'listening' ? readOnlyModes[snapshot.policyMode] : undefined;
      $('commander-status').textContent = mode || statusLabels[snapshot.status];
      $('commander-status').className = 'status-pill ' + (mode ? 'paused' : snapshot.status);
      $('copy-main-thread').hidden = !snapshot.mainThreadLink;
      setComposer();
      updateSection('rail', [snapshot.status, snapshot.policyMode, snapshot.mainThreadId, snapshot.blockers, snapshot.reviews,
        snapshot.artifactReviews, snapshot.proposals], renderRail);
      updateSection('chat', [snapshot.mainThreadId, snapshot.messages], renderMessages);
      updateSection('proposals', snapshot.proposals, renderProposals);
      updateSection('timeline', snapshot.timeline, renderReceipts);
    } catch (error) {
      if (sequence === refreshSequence) $('rail-status').textContent = '无法读取状态：' + error.message;
    }
  }

  function openDrawer(title, trigger, back) {
    lastFocus = trigger;
    drawerBack = back;
    $('drawer').hidden = false;
    $('app').classList.add('has-drawer');
    $('drawer-title').textContent = title;
    $('drawer-back').hidden = !back;
    $('drawer-body').replaceChildren();
    $('drawer-close').focus();
    if (snapshot) renderRail();
    return ++selection;
  }

  function closeDrawer() {
    ++selection;
    $('drawer').hidden = true;
    $('app').classList.remove('has-drawer');
    const trigger = lastFocus;
    const entryId = trigger?.dataset.entryId;
    lastFocus = undefined;
    drawerBack = undefined;
    if (snapshot) renderRail();
    if (entryId) Array.from($('rail').querySelectorAll('[data-entry-id]')).find((element) =>
      element.dataset.entryId === entryId)?.focus();
    else trigger?.focus();
  }

  function openPanel(title, trigger, back) {
    openDrawer(title, trigger, back);
    const panel = node('div', '');
    $('drawer-body').append(panel);
    return panel;
  }

  async function openBlocker(id, trigger) {
    const current = openDrawer('待办详情', trigger);
    const body = $('drawer-body');
    body.append(node('p', 'side-note', '正在读取证据…'));
    let detail;
    try {
      detail = await bridge.request({ op: 'blocker_detail', id });
    } catch (error) {
      if (current === selection) body.replaceChildren(node('p', 'hint error', error.message));
      return;
    }
    if (current !== selection) return;
    const { blocker } = detail;
    $('drawer-title').textContent = blocker.title;
    body.replaceChildren(node('p', 'side-note', blocker.detail));
    const evidence = node('dl', 'kv');
    for (const [key, value] of [
      ['来源', detail.thread?.title || blocker.sourceRef],
      ['怎么复核', detail.verifyRule],
      ['自动收口', detail.autoCloseWhen],
      ['最近核对', timeLabel(detail.verifiedAt)],
    ]) evidence.append(node('dt', '', key), node('dd', '', value));
    body.append(evidence);
    const actions = node('div', 'btn-row');
    if (detail.thread?.link) actions.append(button('复制原会话链接', () => copyThread(detail.thread.link)));
    if (blocker.actionKind === 'nudge' || blocker.actionKind === 'request_window') {
      const nudge = blocker.actionKind === 'nudge';
      actions.append(button(blocker.actionLabel, async () => {
        const { proposal } = await bridge.request({
          op: 'propose',
          command: (nudge ? '催办：' : '安排本地验收窗口：') + blocker.title,
          kind: nudge ? 'nudge' : 'wake_member',
          summary: nudge ? '请这条工作的执行成员回报进展。' : '请执行成员说明本地验收所需的窗口与步骤。',
          payload: { blockerId: blocker.id, workId: blocker.workId },
        });
        await refresh();
        notice(proposal.status === 'applied' ? '已转达，可在最近操作回执中核对。' : '已生成确认卡。');
      }, 'btn primary'));
    }
    if (blocker.actionKind === 'rebind' && blocker.workId) {
      actions.append(button('登记移交申请', () => openHandoff(blocker.workId, trigger, id), 'btn primary'));
    }
    if (detail.canReviewWork && blocker.actionKind === 'open_review' && blocker.sourceRef.startsWith('task:') && blocker.workId) {
      actions.append(
        button('验收通过', () => finishWork(blocker.workId, true), 'btn primary'),
        button('退回交付', () => finishWork(blocker.workId, false)),
      );
    }
    if (blocker.sourceRef.startsWith('question:') && !$('composer').disabled) {
      actions.append(button('在指挥台回答', () => draftMessage(
        'route_work', `请把我的回答接回「${blocker.title}」（${blocker.sourceRef}）：`,
      )));
    }
    if (!$('composer').disabled) {
      actions.append(button('就此提问', () => draftMessage(
        'reply', `关于「${blocker.title}」（${blocker.sourceRef}），我想了解：`,
      )));
    }
    actions.append(button('暂缓一小时', () => updateBlocker({ op: 'snooze_blocker', id, minutes: 60 }, '已暂缓一小时。')));
    const dismiss = node('details', 'dismiss-action');
    dismiss.append(node('summary', '', '关闭此项'), node('p', 'side-note', '关闭会将此项从待办移除并记入回执。'),
      button('确认关闭', () => updateBlocker({ op: 'dismiss_blocker', id, reason: '主理人手动关闭' }, '已关闭并记入回执。')));
    body.append(actions);
    body.append(dismiss);
    if (detail.messages.length) {
      body.append(node('h3', 'side-title', '相关会话'));
      const messages = node('div', 'related-messages');
      for (const message of [...detail.messages].reverse().slice(0, 12)) {
        const item = node('article', 'msg-mini');
        item.append(node('div', 'msg-mini-who', message.from + ' · ' + timeLabel(message.at)),
          node('div', '', message.text));
        messages.append(item);
      }
      body.append(messages);
    }
  }

  async function openHandoff(workId, trigger, blockerId) {
    const body = openPanel('工作移交', trigger, blockerId ? () => openBlocker(blockerId, trigger) : undefined);
    body.append(node('p', 'side-note', '正在读取移交记录…'));
    const detail = await bridge.request({ op: 'handoff_detail', workId });
    if (!body.isConnected) return;
    body.replaceChildren(node('h3', 'side-title', detail.work.title),
      node('p', 'side-note', '移交申请登记后，需等待 Host 确认旧执行状态。'));
    if (detail.lastExecution) {
      const last = detail.lastExecution;
      body.append(node('p', 'side-note', ['最近执行', last.catId, last.status, last.at && timeLabel(last.at)].filter(Boolean).join(' · ')));
    }
    for (const request of detail.requests) {
      body.append(node('p', 'card', ['待 Host 确认旧执行状态', request.nextCatId, request.note].filter(Boolean).join(' · ')));
    }
    if (!detail.candidates.length) {
      body.append(node('p', 'side-note', '当前授权范围没有其他执行成员。'));
      return;
    }
    const form = node('form', 'edit-form');
    const target = select(detail.candidates.map((cat) => [cat.catId, cat.displayName || cat.catId]), detail.candidates[0].catId);
    const note = node('textarea', 'input');
    form.append(field('拟接手成员', target), field('移交说明', note));
    formActions(form, '登记移交申请', async () => {
      await bridge.request({ op: 'request_handoff', workId, nextCatId: target.value, note: note.value.trim() || undefined });
      await Promise.all([openHandoff(workId, trigger, blockerId), refresh()]);
      notice('已登记移交申请，待 Host 确认旧执行状态。');
    });
    body.append(form);
  }

  async function updateBlocker(operation, message) {
    await bridge.request(operation);
    closeDrawer();
    await refresh();
    notice(message);
  }

  async function finishWork(workId, accepted) {
    await bridge.request({ op: 'accept_work', workId, accepted });
    closeDrawer();
    await refresh();
    notice(accepted ? '已验收这件工作。' : '已登记退回意见。');
  }

  function draftMessage(intent, prefix) {
    const composer = $('composer');
    if (composer.disabled) return notice($('composer-hint').textContent, true);
    if (!$('drawer').hidden) closeDrawer();
    showView('commander');
    composer.value = prefix + composer.value;
    $('composer-intent').value = intent;
    composer.focus();
  }

  function openReview(review, trigger) {
    openDrawer(review.title, trigger);
    const body = $('drawer-body');
    const note = node('textarea', 'input');
    note.placeholder = '退回时可写明要改什么';
    note.setAttribute('aria-label', '审阅意见');
    const actions = node('div', 'btn-row');
    for (const [label, decision] of [['确认这份作品', 'approved'], ['退回修订', 'changes_requested'], ['暂缓', 'deferred']]) {
      actions.append(button(label, async () => {
        await bridge.request({ op: 'decide_review', reviewId: review.id, decision, note: note.value.trim() || undefined });
        closeDrawer();
        await refresh();
        notice('已记录审阅决定。');
      }, decision === 'approved' ? 'btn primary' : 'btn ghost'));
    }
    if (!$('composer').disabled) {
      actions.append(button('就此提问', () => draftMessage(
        'reply', `关于《${review.title}》版本 ${review.revision}（${review.sourceRef}），我想了解：`,
      ), 'btn ghost'));
    }
    body.append(node('p', 'side-note', '版本 ' + review.revision + ' · ' + review.sourceRef), note, actions);
  }

  function showView(view) {
    for (const [name, id] of [['commander', 'app'], ['board', 'board'], ['policy', 'policy-view']]) {
      const active = view === name;
      $(id).hidden = !active;
      const tab = $('open-' + name);
      if (active) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
  }

  function bindReviewRegistration() {
    const dialog = $('review-registration');
    const form = $('review-form');
    const error = $('review-error');
    $('open-review-form').addEventListener('click', () => {
      form.reset();
      error.hidden = true;
      dialog.showModal();
    });
    $('cancel-review').addEventListener('click', () => dialog.close());
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const fields = new FormData(form);
      error.hidden = true;
      void run($('submit-review'), async () => {
        await bridge.request({
          op: 'request_review',
          title: fields.get('title').trim(),
          artifactKind: fields.get('artifactKind'),
          revision: fields.get('revision').trim(),
          sourceRef: fields.get('sourceRef').trim(),
        });
        dialog.close();
        await refresh();
        notice('已登记审阅。');
      }, (message) => {
        error.textContent = message;
        error.hidden = false;
      });
    });
  }

  function start() {
    const helpers = { $, bridge, node, button, field, select, formActions, notice, timeLabel, copyThread,
      openDrawer: openPanel, refresh, ask: (text) => draftMessage('reply', text) };
    board = window.SABoard(helpers);
    board.bind();
    policy = window.SAPolicy(helpers);
    bindReviewRegistration();
    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer-back').addEventListener('click', () => void run($('drawer-back'), drawerBack));
    $('open-commander').addEventListener('click', () => showView('commander'));
    $('open-board').addEventListener('click', () => {
      showView('board');
      void run($('open-board'), board.show);
    });
    $('open-policy').addEventListener('click', () => {
      showView('policy');
      void run($('open-policy'), policy.show);
    });
    $('open-works').addEventListener('click', () => void run($('open-works'), () => board.openWorks($('open-works'))));
    $('copy-main-thread').addEventListener('click', () =>
      void run($('copy-main-thread'), () => copyThread(snapshot.mainThreadLink)));
    $('composer-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const input = $('composer');
      const intent = $('composer-intent');
      const value = input.value.trim();
      if (!value) return;
      const kind = intent.value;
      void run($('composer-send'), async () => {
        const { proposal } = await bridge.request({
          op: 'propose',
          command: value,
          kind,
          summary: kind === 'route_work' ? '请值守助手在授权范围内安排或推进工作。' : '向值守助手提问。',
          payload: {},
        });
        if (input.value.trim() === value) {
          input.value = '';
          if (intent.value === kind) intent.value = 'reply';
        }
        await refresh();
        notice(proposal.status === 'applied' ? '已转达，可在最近操作回执中核对。' : '已生成确认卡。');
      });
    });
    $('composer').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      $('composer-form').requestSubmit($('composer-send'));
    });
    void refresh();
    window.setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
