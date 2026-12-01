'use strict';

// Work topics in the DSH sidebar.
//
// 1. Grouped view: every active topic shows its conversations (bounded), with a
//    stable /topics/<id> link to the default-UI console.
// 2. Legacy upgrade: while the manual-group view is open, each group offers
//    "use this group as a topic" through POST /api/work-topics/from-attention-group.
//
// The Host REST contract is the only source; nothing is cached in the theme and
// an unavailable Host simply hides the block.
(function () {
  const label = (zh, en) => (S.lang === 'en' ? en : zh);
  const MAX_TOPICS = 8;
  const MAX_ROWS = 6;
  let state = { load: 'idle', topics: null };
  let notice = '';

  const escapeHtml = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
    );

  function load() {
    state = { load: 'loading', topics: null };
    api
      .get('/api/work-topics?status=active')
      .then(async (response) => {
        const summaries = Array.isArray(response?.topics) ? response.topics.slice(0, MAX_TOPICS) : [];
        const details = await Promise.all(
          summaries.map((entry) => {
            const id = entry?.topic?.id ?? entry?.id ?? '';
            if (!id) return Promise.resolve({ id: '', threadIds: [] });
            return api
              .get('/api/work-topics/' + encodeURIComponent(id))
              .then((detail) => ({ id, threadIds: Array.isArray(detail?.threadIds) ? detail.threadIds : [] }))
              .catch(() => ({ id, threadIds: [] }));
          }),
        );
        const byId = new Map(details.map((item) => [item.id, item.threadIds]));
        state = {
          load: 'ready',
          topics: summaries.map((entry) => {
            const topic = entry?.topic ?? entry;
            const id = topic?.id ?? '';
            return { id, title: topic?.title || id, threadIds: byId.get(id) || [] };
          }),
        };
        render(true);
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
    const rows = topic.threadIds
      .filter((threadId) => threadTitle(threadId))
      .slice(0, MAX_ROWS)
      .map((threadId) =>
        '<button type="button" class="dsh-wt-row"' +
        actAttrs('thread', { id: threadId }) +
        ' title="' + escapeHtml(threadTitle(threadId)) + '">' +
        escapeHtml(threadTitle(threadId)) +
        '</button>',
      )
      .join('');
    const hidden = topic.threadIds.length - MAX_ROWS;
    const more = hidden > 0
      ? '<a class="dsh-wt-more" href="/topics/' + encodeURIComponent(topic.id) + '">+' + hidden + ' ' +
        escapeHtml(label('条会话', 'conversations')) + '</a>'
      : '';
    return rows + more;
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
          '<div class="dsh-wt-rows">' + topicRows(topic) + '</div>' +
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
    return notice ? '<div class="dsh-wt-notice" role="status">' + escapeHtml(notice) + '</div>' : '';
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

  function upgradeBlock() {
    const groups = groupSections();
    if (!groups.length) return '';
    const buttons = groups
      .map(
        (section) =>
          '<button type="button" class="dsh-wt-upgrade"' +
          actAttrs('dshWtFromGroup', { gid: section.head.id, name: section.head.name }) +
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

  A.dshWtFromGroup = async function (args) {
    const gid = args && args.gid;
    if (!gid) return;
    notice = '';
    try {
      await api.post('/api/work-topics/from-attention-group', {}, {
        groupId: gid,
        title: (args && args.name) || label('新工作主题', 'New work topic'),
      });
      notice = label('已创建并关联该分组的会话。', 'Created the topic and attached this group.');
      state = { load: 'idle', topics: null };
      load();
    } catch (error) {
      notice = error && error.message ? error.message : label('创建工作主题失败', 'Could not create the topic');
      render(true);
    }
  };

  const drawNav = PDL_COMPONENTS.navShell;
  if (drawNav) {
    PDL_COMPONENTS.navShell = function (props, scope, root) {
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