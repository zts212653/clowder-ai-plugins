'use strict';

// Work topics in the DSH sidebar: a read-only list of the owner's topics with
// stable /topics/<id> links (#topic/<id> stays canonical). The list is fetched from the Host REST contract and
// is never cached in the theme; failures simply hide the block.
(function () {
  const label = (zh, en) => (S.lang === 'en' ? en : zh);
  let topics = null;
  let failed = false;

  const escapeHtml = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
    );

  function load() {
    api
      .get('/api/work-topics?status=active')
      .then((response) => {
        topics = Array.isArray(response?.topics) ? response.topics : [];
        failed = false;
        render(true);
      })
      .catch(() => {
        // An unavailable Host must not break the sidebar.
        failed = true;
        topics = null;
      });
  }

  function topicBlock() {
    if (!topics || topics.length === 0) return '';
    const rows = topics
      .slice(0, 8)
      .map((entry) => {
        const topic = entry?.topic ?? entry;
        if (!topic?.id) return '';
        const title = topic.title || topic.id;
        return (
          '<a class="dsh-wt-link" href="/topics/' +
          encodeURIComponent(topic.id) +
          '" data-wt="' +
          escapeHtml(topic.id) +
          '">' +
          escapeHtml(title) +
          '</a>'
        );
      })
      .join('');
    if (!rows) return '';
    return (
      '<div class="dsh-wt" data-wt-block>' +
      '<div class="dsh-wt-head"><span>' +
      escapeHtml(label('工作主题', 'Work topics')) +
      '</span></div>' +
      rows +
      '</div>'
    );
  }

  const drawNav = PDL_COMPONENTS.navShell;
  if (drawNav) {
    PDL_COMPONENTS.navShell = function (props, scope, root) {
      const html = drawNav(props, scope, root);
      const section = topicBlock();
      if (!section) return html;
      const marker = '<div class="dsh-workspace-label">';
      return html.includes(marker) ? html.replace(marker, section + marker) : html;
    };
  }

  onRender(function () {
    if (topics === null && !failed) load();
  });
})();