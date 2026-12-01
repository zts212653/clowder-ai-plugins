'use strict';

(function () {
  const popup = PDL_VIEWS['chat.pop']?.blocks.find(block => block.type === 'pop');
  const projects = popup?.blocks.find(block => block.blocks?.some(child => child.id === 'ppProj'));
  const search = popup?.blocks.find(block => block.items?.some(item => item.id === 'pp-path'));
  if (!projects || !search) return;

  const [browse, lobby, existing] = projects.item.nodes[''];
  const baseNodes = [
    { ...existing, item: { ...existing.item, sub: undefined } },
    { ...lobby, sub: undefined },
    { ...browse, icon: 'plus', name: 't:dshProjects.add' },
  ];
  projects.item.nodes[''] = baseNodes;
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

  // Work topics: starting a conversation in a topic directory must carry the
  // topic and the binding, so it goes through the shared topic-bound action
  // (A.dshWtStart) instead of only changing cs.homeProj.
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

  function applyNodes(topicId) {
    if (!topicId || topicDirs.items.length === 0) {
      projects.item.nodes[''] = baseNodes;
      return;
    }
    const topicNodes = topicDirs.items.map((directory) => ({
      name: directory.label,
      icon: 'folder',
      sub: [{ text: directory.path, mono: true }],
      act: 'dshWtStart',
      args: { topicId, bindingId: directory.bindingId },
    }));
    projects.item.nodes[''] = [...topicNodes, ...baseNodes];
  }

  function ensureTopicDirectories() {
    const topicId = activeTopicId();
    if (topicDirs.topicId === topicId || topicDirs.loading) return;
    topicDirs = { topicId, loading: Boolean(topicId), items: [] };
    applyNodes(topicId);
    if (!topicId) {
      render(true);
      return;
    }
    api
      .get('/api/work-topics/' + encodeURIComponent(topicId))
      .then((detail) => {
        topicDirs = {
          topicId,
          loading: false,
          items: (detail?.directories || [])
            .filter((directory) => directory.canStartThread)
            .map((directory) => ({
              bindingId: directory.binding?.bindingId || '',
              label: directory.binding?.label || topicDirectoryPath(directory),
              path: topicDirectoryPath(directory),
            })),
        };
        applyNodes(topicId);
        render(true);
      })
      .catch(() => {
        topicDirs = { topicId, loading: false, items: [] };
        applyNodes(topicId);
      });
  }

  onRender(ensureTopicDirectories);

  const withTopicDirectories = VM.chatPop;
  VM.chatPop = function () {
    const model = withTopicDirectories();
    ensureTopicDirectories();
    return model;
  };
})();