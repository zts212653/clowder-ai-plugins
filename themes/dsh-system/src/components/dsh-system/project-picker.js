'use strict';

(function () {
  const popup = PDL_VIEWS['chat.pop']?.blocks.find(block => block.type === 'pop');
  const projects = popup?.blocks.find(block => block.blocks?.some(child => child.id === 'ppProj'));
  const search = popup?.blocks.find(block => block.items?.some(item => item.id === 'pp-path'));
  if (!projects || !search) return;

  const [browse, lobby, existing] = projects.item.nodes[''];
  projects.item.nodes[''] = [
    { ...existing, item: { ...existing.item, sub: undefined } },
    { ...lobby, sub: undefined },
    { ...browse, icon: 'plus', name: 't:dshProjects.add' },
  ];
  search.items.find(item => item.id === 'pp-path').value = '$.browse.query';
  popup.blocks.splice(popup.blocks.indexOf(search) + 1, 0, {
    type: 'text',
    variant: 'meta',
    when: '$.browse.root',
    text: { t: 'dshProjects.location', args: ['$.browse.root'] },
  });

  const openPage = A.popPage;
  A.popPage = function (data) {
    if (CS.pop?.kind === 'projPick' && data.v === 'browse') {
      CS.f['pp-path'] = '';
      CS.pop.stack = ['main'];
    }
    return openPage(data);
  };

  const popupModel = VM.chatPop;
  VM.chatPop = function () {
    const model = popupModel();
    if (!model?.browse) return model;
    const query = CS.f['pp-path'] || '';
    return {
      ...model,
      from: { kind: 'projPick', subpage: 'main' },
      browse: { ...model.browse, query, completions: query.trim() ? model.browse.completions : [] },
    };
  };

  const completePath = INPUTS.cafePathComplete;
  INPUTS.cafePathComplete = function (event) {
    if (event.target.value.trim()) return completePath(event);
    CS.f['pp-path'] = event.target.value;
    render(true);
  };

  const goToPath = FORMS.cafePathGo;
  FORMS.cafePathGo = async function () {
    if (!val('pp-path').trim() || !await goToPath()) return;
    CS.f['pp-path'] = '';
    render(true);
  };

  // Work topics: a new conversation can start inside one of the topic's bound
  // directories. The entries join the picker's existing project list, so the
  // normal "new conversation in this directory" path stays authoritative.
  const label = (zh, en) => (S.lang === 'en' ? en : zh);
  let topicDirs = { topicId: null, loading: false, items: [] };

  function activeTopicId() {
    const hash = typeof location === 'undefined' ? '' : location.hash || '';
    const fromHash = /^#topic\/([^/?#]+)/.exec(hash);
    if (fromHash) return decodeURIComponent(fromHash[1]);
    const path = typeof location === 'undefined' ? '' : location.pathname || '';
    const fromPath = /^\/topics\/([^/?#]+)/.exec(path);
    return fromPath ? decodeURIComponent(fromPath[1]) : null;
  }

  function topicDirectoryPath(directory) {
    const base = directory?.binding?.canonicalPath || '';
    const sub = directory?.binding?.subPath || '';
    return sub ? base.replace(/\/+$/, '') + '/' + sub.replace(/^\/+/, '') : base;
  }

  function ensureTopicDirectories() {
    const topicId = activeTopicId();
    if (topicDirs.topicId === topicId || topicDirs.loading) return;
    topicDirs = { topicId, loading: Boolean(topicId), items: [] };
    if (!topicId) return;
    api
      .get('/api/work-topics/' + encodeURIComponent(topicId))
      .then((detail) => {
        topicDirs = {
          topicId,
          loading: false,
          items: (detail?.directories || [])
            .filter((directory) => directory.canStartThread)
            .map((directory) => {
              const path = topicDirectoryPath(directory);
              return { id: path, path, name: directory.binding?.label || path, icon: 'folder' };
            }),
        };
        render(true);
      })
      .catch(() => {
        topicDirs = { topicId, loading: false, items: [] };
      });
  }

  onRender(ensureTopicDirectories);

  const withTopicDirectories = VM.chatPop;
  VM.chatPop = function () {
    const model = withTopicDirectories();
    ensureTopicDirectories();
    if (!model || !topicDirs.items.length) return model;
    const items = topicDirs.items.map((item) => ({ ...item }));
    return { ...model, projects: [...items, ...(model.projects || [])] };
  };
})();