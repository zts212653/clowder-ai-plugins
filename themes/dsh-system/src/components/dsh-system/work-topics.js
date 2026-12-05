'use strict';

// Work topics in the DSH sidebar.
//
// 1. Grouped view: every active topic expands to its conversations and its bound
//    directories (real path + a topic-bound "start a conversation" action).
// 2. Legacy upgrade: a manual group is previewed first (dry run), then the owner
//    confirms; the group itself is never mutated.
//
// The Host REST contract is the only source; nothing is cached in the theme and
// an unavailable Host simply hides the block.
(function () {
  const label = (zh, en) => (S.lang === 'en' ? en : zh);
  const MAX_TOPICS = 8;
  const MAX_ROWS = 6;
  let state = { load: 'idle', topics: null };
  let notice = '';
  let pendingUpgrade = null;
  let retryStart = null;
  let starting = false;

  function renderWorkTopics() {
    CS.dshWorkTopicsRevision = (CS.dshWorkTopicsRevision || 0) + 1;
    render(true);
  }

  const escapeHtml = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
    );

  function topicDirectoryPath(probe) {
    const base = probe?.binding?.canonicalPath || '';
    const sub = probe?.binding?.subPath || '';
    return sub ? base.replace(/\/+$/, '') + '/' + sub.replace(/^\/+/, '') : base;
  }

  function load() {
    state = { load: 'loading', topics: null };
    api
      .get('/api/work-topics?status=active')
      .then(async (response) => {
        const summaries = Array.isArray(response?.topics) ? response.topics.slice(0, MAX_TOPICS) : [];
        const details = await Promise.all(
          summaries.map((entry) => {
            const id = entry?.topic?.id ?? entry?.id ?? '';
            if (!id) return Promise.resolve(null);
            return api
              .get('/api/work-topics/' + encodeURIComponent(id))
              .then((detail) => ({ id, detail }))
              .catch(() => ({ id, detail: null }));
          }),
        );
        const byId = new Map(details.filter(Boolean).map((item) => [item.id, item.detail]));
        state = {
          load: 'ready',
          topics: summaries.map((entry) => {
            const topic = entry?.topic ?? entry;
            const id = topic?.id ?? '';
            const detail = byId.get(id) || {};
            return {
              id,
              title: topic?.title || id,
              threadIds: Array.isArray(detail.threadIds) ? detail.threadIds : [],
              directories: (detail.directories || [])
                .filter((probe) => probe.canStartThread)
                .map((probe) => ({
                  bindingId: probe.binding?.bindingId || '',
                  label: probe.binding?.label || topicDirectoryPath(probe),
                  path: topicDirectoryPath(probe),
                })),
            };
          }),
        };
        renderWorkTopics();
      })
      .catch(() => {
        state = { load: 'error', topics: null };
      });
  }

  function threadTitle(threadId) {
    const thread = (sidebarData().threads || []).find((row) => row.id === threadId);
    return thread ? thread.title || thread.id : '';
  }

  function topicRows(topic) {
    const visible = topic.threadIds.filter((threadId) => threadTitle(threadId));
    const rows = visible
      .slice(0, MAX_ROWS)
      .map(
        (threadId) =>
          '<button type="button" class="dsh-wt-row"' +
          actAttrs('thread', { id: threadId }) +
          ' title="' + escapeHtml(threadTitle(threadId)) + '">' +
          escapeHtml(threadTitle(threadId)) +
          '</button>',
      )
      .join('');
    const hidden = visible.length - MAX_ROWS;
    const more =
      hidden > 0
        ? '<a class="dsh-wt-more" href="/topics/' + encodeURIComponent(topic.id) + '">+' + hidden + ' ' +
          escapeHtml(label('条会话', 'conversations')) + '</a>'
        : '';
    return rows + more;
  }

  function topicDirectories(topic) {
    return topic.directories
      .map(
        (directory) =>
          '<div class="dsh-wt-dir"><span class="dsh-wt-path" title="' + escapeHtml(directory.path) + '">' +
          escapeHtml(directory.path) + '</span>' +
          '<button type="button" class="dsh-wt-start"' +
          actAttrs('dshWtStart', { topicId: topic.id, bindingId: directory.bindingId }) +
          '>' + escapeHtml(label('在此开会话', 'Start here')) + '</button></div>',
      )
      .join('');
  }

  function topicBlock() {
    if (state.load !== 'ready' || !state.topics || state.topics.length === 0) return '';
    const topics = state.topics
      .map(
        (topic) =>
          '<details class="dsh-wt-topic">' +
          '<summary class="dsh-wt-summary">' +
          '<a class="dsh-wt-link" href="/topics/' + encodeURIComponent(topic.id) + '">' +
          escapeHtml(topic.title) +
          '</a>' +
          '<span class="dsh-wt-count">' + topic.threadIds.length + '</span>' +
          '</summary>' +
          '<div class="dsh-wt-rows">' + topicRows(topic) + topicDirectories(topic) + '</div>' +
          '</details>',
      )
      .join('');
    return (
      '<div class="dsh-wt" data-wt-block>' +
      '<div class="dsh-wt-head"><span>' + escapeHtml(label('工作主题', 'Work topics')) +
      '</span><a class="dsh-wt-all" href="/topics">' + escapeHtml(label('全部', 'All')) + '</a></div>' +
      topics +
      noticeBlock() +
      '</div>'
    );
  }

  function noticeBlock() {
    if (!notice && !retryStart) return '';
    return '<div class="dsh-wt-notice" role="status">' + escapeHtml(notice) +
      (retryStart
        ? '<button type="button"' + actAttrs('dshWtRetryStart', {}) + '>' +
          escapeHtml(label('重试开会话', 'Retry starting conversation')) + '</button>'
        : '') +
      '</div>';
  }

  function groupSections() {
    if (CS.group !== 'recent') return [];
    try {
      const model = VM.navThreads() || {};
      return (model.sections || [])
        .filter((section) => section.head && section.head.kind === 'group')
        .slice(0, MAX_ROWS);
    } catch (error) {
      return [];
    }
  }

  function previewBlock() {
    if (!pendingUpgrade) return '';
    const preview = pendingUpgrade.preview || {};
    const threads = Array.isArray(preview.threads) ? preview.threads.length : 0;
    const skipped = Array.isArray(preview.skipped) ? preview.skipped : [];
    const skippedText = skipped
      .slice(0, 3)
      .map((item) => item.reason === 'already_in_topic'
        ? label('已在其他主题', 'already in another topic')
        : (item.reason || item.threadId || ''))
      .filter(Boolean)
      .join(' · ');
    // The dry-run preview lists every group thread and the ones already in a topic.
    const attachable = Math.max(0, threads - skipped.length);
    if (attachable === 0) {
      return '<div class="dsh-wt-preview" role="status">' +
        escapeHtml(label('该分组没有可纳入的会话（都已在其他主题），不会创建空主题。',
          'No conversation in this group can join a topic; no empty topic will be created.')) +
        '<button type="button" class="dsh-wt-upgrade"' + actAttrs('dshWtCancel', {}) + '>' +
        escapeHtml(label('取消', 'Cancel')) + '</button></div>';
    }
    return '<div class="dsh-wt-preview" role="status">' +
      escapeHtml(label('将纳入 ', 'Will include ') + attachable + label(' 个会话', ' conversations') +
        (skipped.length ? label('，跳过 ' + skipped.length + ' 个：', ', skipped ' + skipped.length + ': ') + skippedText : '')) +
      '<button type="button" class="dsh-wt-upgrade"' + actAttrs('dshWtConfirm', {}) + '>' +
      escapeHtml(label('确认建题', 'Create topic')) + '</button>' +
      '<button type="button" class="dsh-wt-upgrade"' + actAttrs('dshWtCancel', {}) + '>' +
      escapeHtml(label('取消', 'Cancel')) + '</button></div>';
  }

  function upgradeBlock() {
    if (pendingUpgrade) return '<div class="dsh-wt-upgrade-box">' + previewBlock() + '</div>';
    const groups = groupSections();
    if (!groups.length) return '';
    const buttons = groups
      .map(
        (section) =>
          '<button type="button" class="dsh-wt-upgrade"' +
          actAttrs('dshWtPreviewGroup', { gid: section.head.id, name: section.head.name }) +
          '>' +
          escapeHtml(label('用「', 'Use "') + section.head.name + label('」建主题', '" as a topic')) +
          '</button>',
      )
      .join('');
    return (
      '<div class="dsh-wt-upgrade-box"><div class="dsh-wt-head"><span>' +
      escapeHtml(label('升级手动分组', 'Upgrade a manual group')) +
      '</span></div>' + buttons + '</div>'
    );
  }

  A.dshWtPreviewGroup = async function (args) {
    const gid = args && args.gid;
    if (!gid) return;
    notice = '';
    try {
      const preview = await api.post('/api/work-topics/from-attention-group', {}, {
        groupId: gid,
        title: (args && args.name) || label('新工作主题', 'New work topic'),
        dryRun: true,
      });
      pendingUpgrade = { gid, name: (args && args.name) || '', preview: preview && preview.preview };
      renderWorkTopics();
    } catch (error) {
      notice = error && error.message ? error.message : label('预览失败', 'Preview failed');
      renderWorkTopics();
    }
  };

  A.dshWtCancel = function () {
    pendingUpgrade = null;
    renderWorkTopics();
  };

  A.dshWtConfirm = async function () {
    const pending = pendingUpgrade;
    if (!pending) return;
    pendingUpgrade = null;
    try {
      const result = await api.post('/api/work-topics/from-attention-group', {}, {
        groupId: pending.gid,
        title: pending.name || label('新工作主题', 'New work topic'),
      });
      const attached = Array.isArray(result && result.attachedThreadIds) ? result.attachedThreadIds.length : 0;
      notice = attached
        ? label('已创建主题并关联 ' + attached + ' 个会话，原分组保持不变。',
            'Created the topic with ' + attached + ' conversations; the group is unchanged.')
        : label('已创建主题，但原组会话都已在其他主题，未建立关联；原分组保持不变。',
            'Created the topic, but every conversation already belongs to another topic; nothing was attached and the group is unchanged.');
      state = { load: 'idle', topics: null };
      load();
    } catch (error) {
      notice = error && error.message ? error.message : label('创建工作主题失败', 'Could not create the topic');
      renderWorkTopics();
    }
  };

  async function startThread(args) {
    if (starting) return;
    starting = true;
    notice = '';
    try {
      const result = await chatAction('wtCreateThread', args);
      retryStart = result?.retry ?? null;
      if (result?.ok && result.details?.threadId) return A.thread({ id: result.details.threadId });
      notice = result?.message || label('开会话失败', 'Could not start the conversation');
      if (result?.code === 'DIRECTORY_UNAVAILABLE' || result?.code === 'DIRECTORY_NOT_FOUND') load();
    } finally {
      starting = false;
      renderWorkTopics();
    }
  }
  A.dshWtStart = function (args) {
    if (!args?.topicId || !args?.bindingId) return;
    return startThread({ workTopicId: args.topicId, directoryBindingId: args.bindingId });
  };
  A.dshWtRetryStart = () => retryStart && startThread(retryStart);

  const drawNav = PDL_COMPONENTS.navShell;
  if (drawNav) {
    PDL_COMPONENTS.navShell = function (props, scope, root) {
      // The PDL renderer only redraws views that read a changed tracked state key.
      void CS.dshWorkTopicsRevision;
      const html = drawNav(props, scope, root);
      const section = topicBlock() + upgradeBlock();
      if (!section) return html;
      const marker = '<div class="dsh-workspace-label">';
      return html.includes(marker) ? html.replace(marker, section + marker) : html;
    };
  }

  onRender(function () {
    if (state.load === 'idle') load();
  });
})();
