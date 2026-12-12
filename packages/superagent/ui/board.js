(function () {
  'use strict';

  window.SABoard = function ({ $, bridge, node, button, field, select, formActions, notice, timeLabel, copyThread, openDrawer, refresh, ask }) {
    const status = { need_me: '待我决定', blocked: '阻塞', waiting: '外部依赖', advancing: '推进中', unverified: '待核实', done: '已收口', paused: '已暂停' };
    const dots = { need_me: 'need', blocked: 'blocked', waiting: 'waiting', advancing: 'advancing' };
    const formats = { html: 'HTML 原型', ppt: 'PPT 演示稿', markdown: 'Markdown 方案', table: '实测与验收表', receipt: '回执' };
    const reviewStatus = { pending: '待审阅', approved: '已确认', changes_requested: '待修订', deferred: '已暂缓', superseded: '已换版' };
    const scope = { selected: '已选监听', work: '执行会话', source: '来源会话' };
    const workStatus = { todo: '待开始', doing: '进行中', blocked: '阻塞', done: '已完成', unknown: '待核实', satisfied: '已验收', cancelled: '已取消', abandoned: '已放弃' };
    const stageStatus = { pending: '待开始', in_progress: '进行中', blocked: '阻塞', completed: '已完成' };
    const checkKinds = { review: '作品审阅', evidence: '来源会话回执' };
    let board;
    let tab = 'themes';
    let group = '';
    let format = '';
    let openedTheme;
    let request = 0;

    function note(text) { return node('p', 'side-note', text); }

    function contains(query, ...values) {
      return values.filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
    }

    function label(state) {
      const tag = node('span', 'state-label');
      tag.append(node('span', 'dot ' + (dots[state] || '')), status[state] || state);
      return tag;
    }

    function section(title, ...content) {
      const result = node('section', 'detail-section');
      result.append(node('h3', '', title), ...content);
      return result;
    }

    function metadata(parts) {
      return node('p', 'item-meta', parts.filter(Boolean).join(' · '));
    }

    function listRow(title, subtitle, action, tags = []) {
      const row = node('div', 'list-row');
      const info = node('div', 'list-info');
      info.append(node('strong', '', title), ...tags);
      if (subtitle) info.append(node('p', 'item-meta', subtitle));
      row.append(info, action);
      return row;
    }

    function query() { return $('board-search').value.trim().toLocaleLowerCase(); }

    function inspector(title, back) {
      const panel = $('board-detail');
      panel.hidden = false;
      const head = node('header', 'side-head');
      const heading = Object.assign(node('h2', 'side-title', title), { tabIndex: -1 });
      head.append(heading, button(back ? '返回' : '收起', back || closeInspector));
      panel.replaceChildren(head);
      panel.scrollTop = 0;
      heading.focus();
      return panel;
    }

    function closeInspector() {
      openedTheme = undefined;
      $('board-detail').hidden = true;
      $('board-detail').replaceChildren();
    }

    function themeRow(theme) {
      const artifacts = themeArtifacts(theme);
      const summary = [theme.threadIds.length + ' 会话', artifacts.length + ' 作品', theme.goal?.nextStep].filter(Boolean).join(' · ');
      const actions = node('div', 'btn-row');
      actions.append(button('去指挥台追问', () => ask('关于主题「' + theme.title + '」，我想了解：')),
        button('进入主题', () => showTheme(theme.id), 'btn'));
      return listRow(theme.title, summary, actions, [label(themeState(theme))]);
    }

    function themeState(theme) {
      return theme.paused && theme.status !== 'done' ? 'paused' : theme.status;
    }

    function themeArtifacts(theme) {
      const matched = new Set(theme.artifacts.map((item) => item.id));
      return board.artifacts.filter((item) => item.themeId === theme.id || matched.has(item.id));
    }

    function drawThemes(list) {
      const triage = node('div', 'triage-strip');
      const q = query();
      const themes = board.themes.filter((theme) => contains(q, theme.title, theme.goal?.objective, theme.goal?.nextStep,
        ...board.threads.filter((thread) => thread.themeId === theme.id).map((thread) => thread.title),
        ...board.works.filter((work) => theme.threadIds.includes(work.threadId)).map((work) => work.title)));
      Object.keys(dots).forEach((key) => {
        const choice = button('', () => { group = group === key ? '' : key; draw(); }, 'triage-cell');
        choice.classList.toggle('is-active', group === key);
        choice.setAttribute('aria-pressed', String(group === key));
        choice.append(label(key), node('strong', '', themes.filter((theme) => themeState(theme) === key).length), node('span', 'item-meta', '主题'));
        triage.append(choice);
      });
      list.append(triage);
      if (!themes.length) list.append(note(q ? '没有匹配的主题。' : '暂无可见主题。'));
      for (const [key, title] of Object.entries(status)) {
        if (group && group !== key) continue;
        const entries = themes.filter((theme) => themeState(theme) === key);
        if (!entries.length) continue;
        const fold = key === 'done' || key === 'paused';
        const section = node(fold ? 'details' : 'section', 'board-group');
        section.append(node(fold ? 'summary' : 'h3', 'board-group-title', title + ' · ' + entries.length));
        const rows = node('div', 'hairline-list');
        rows.append(...entries.map(themeRow));
        section.append(rows);
        list.append(section);
      }
    }

    function sourceTitle(item) {
      return typeof item === 'string' ? item : item.title || item.label || item.detail || item.sourceRef || item.id;
    }

    function workTable(works) {
      const table = node('table', 'board-table');
      const header = table.createTHead().insertRow();
      ['工作', '执行成员', '状态', '会话'].forEach((title) => header.append(node('th', '', title)));
      const rows = table.createTBody();
      for (const work of works) {
        const row = rows.insertRow();
        const closed = ['satisfied', 'cancelled', 'abandoned'].includes(work.closure);
        [work.title, work.workerId, workStatus[closed ? work.closure : work.status]].forEach((value) =>
          row.insertCell().append(value || '—'));
        if (work.link) row.insertCell().append(button('复制链接', () => copyThread(work.link)));
        else row.insertCell().textContent = work.threadTitle || '—';
      }
      return table;
    }

    function drawTiming(list) {
      const q = query();
      const prs = new Map();
      for (const theme of board.themes) {
        for (const pr of theme.prs) {
          const key = typeof pr === 'string' ? pr : pr.subjectKey || pr.sourceRef;
          if (key && contains(q, key, sourceTitle(pr), theme.title)) prs.set(key, { pr, title: theme.title });
        }
      }
      if (!prs.size) {
        list.append(note(q ? '没有匹配的 PR。' : '当前范围没有可定位的 PR 证据。'));
      } else {
        const table = node('table', 'board-table');
        const header = table.createTHead().insertRow();
        ['PR 与来源主题', '当前状态', '执行', '等待'].forEach((title) => header.append(node('th', '', title)));
        const rows = table.createTBody();
        for (const [key, { pr, title }] of prs) {
          const row = rows.insertRow();
          const source = row.insertCell();
          source.append(node('strong', '', sourceTitle(pr) || key), metadata([title, key, pr.updatedAt && timeLabel(pr.updatedAt)]));
          if (pr.url) source.append(button('复制 PR 链接', async () => {
            await bridge.copy(pr.url);
            notice('已复制 PR 链接。');
          }));
          [pr.statusLabel || workStatus[pr.status], typeof pr.activeWorkHours === 'number' ? pr.activeWorkHours + ' 小时' : null,
            typeof pr.waitHours === 'number' ? pr.waitHours + ' 小时' : null].forEach((value) => row.insertCell().append(value || '待核实'));
        }
        list.append(table);
      }
    }

    function artifactRow(item, open) {
      const theme = board.themes.find((value) => value.id === item.themeId);
      return listRow(item.title, [theme?.title, '版本 ' + item.version, item.summary].filter(Boolean).join(' · '),
        button('预览', (trigger) => open(item, trigger), 'btn'),
        [node('span', 'tag', formats[item.format]), ...(item.reviewStatus ? [node('span', 'tag', reviewStatus[item.reviewStatus] || item.reviewStatus)] : [])]);
    }

    function drawArtifacts(list, open, register, q) {
      const filters = node('div', 'btn-row work-filters');
      for (const [key, title] of [['', '全部'], ...Object.entries(formats)]) {
        const choice = button(title, () => {
          format = key;
          draw();
          if (register) register();
        }, format === key ? 'btn primary' : 'btn');
        choice.setAttribute('aria-pressed', String(format === key));
        filters.append(choice);
      }
      const items = board.artifacts.filter((item) => (!format || item.format === format) &&
        contains(q, item.title, item.summary, item.version, board.themes.find((theme) => theme.id === item.themeId)?.title));
      const rows = node('div', 'hairline-list');
      rows.append(...items.map((item) => artifactRow(item, open)));
      list.replaceChildren(filters, items.length ? rows : note(q ? '没有匹配的作品。' : '没有符合条件的作品。'));
    }

    function draw() {
      if (!board) return;
      const list = $('board-list');
      list.replaceChildren();
      if (tab === 'themes') drawThemes(list);
      else if (tab === 'artifacts') {
        drawArtifacts(list, (item) => showArtifact(item, () => inspector('作品预览')), null, query());
        list.prepend(button('登记作品', () => artifactEditor(inspector('登记作品')), 'btn register-artifact'));
      }
      else drawTiming(list);
      $('board-search').placeholder = tab === 'themes' ? '搜索主题、会话、工作' : tab === 'artifacts' ? '搜索作品、版本、主题' : '搜索 PR 或主题';
      const names = [['四态主题总览', board.themes.length], ['全主题重点作品', board.artifacts.length],
        ['PR 耗时与阻塞', new Set(board.themes.flatMap((theme) => theme.prs.map(sourceTitle))).size]];
      Array.from($('board-tabs').children).forEach((control, index) => {
        const [name, count] = names[index];
        control.textContent = name + ' (' + count + ')';
      });
    }

    async function load() {
      const current = ++request;
      try {
        const data = await bridge.request({ op: 'board' });
        if (current !== request) return;
        board = { ...data, themes: data.themes || [], threads: data.threads || [], artifacts: data.artifacts || [] };
        draw();
      } catch (error) {
        if (current === request) $('board-list').replaceChildren(note(error.message));
        throw error;
      }
    }

    function threadActions(thread, theme) {
      const actions = node('div', 'btn-row');
      actions.append(button('改归属', () => showThread(thread.id, theme.id), 'btn'));
      if (thread.deepLinkUrl) actions.append(button('复制原会话链接', () => copyThread(thread.deepLinkUrl)));
      return actions;
    }

    function goalEditor(theme, holder, bindThread) {
      const form = node('form', 'edit-form');
      const expectedRevision = board.revision;
      const goal = theme?.goal;
      const name = node('input', 'input');
      name.required = true;
      name.maxLength = 180;
      name.value = theme?.title || '';
      const objective = node('textarea', 'input');
      objective.maxLength = 4000;
      objective.value = goal?.objective || '';
      const nextStep = node('textarea', 'input');
      nextStep.maxLength = 2000;
      nextStep.value = goal?.nextStep || '';
      const active = select([['', '未指定']], '');
      const stageRows = node('div', 'stage-editor');
      const stages = [];
      const addedAt = Date.now();
      let nextId = 0;

      function updateActive() {
        const current = active.value;
        const options = [['', '未指定'], ...stages.map((row, index) => [row.id, row.name.value.trim() || '阶段 ' + (index + 1)])];
        active.replaceChildren(...select(options, '').children);
        active.value = stages.some((row) => row.id === current) ? current : '';
      }

      function addStage(saved) {
        const id = saved?.id || 'stage-' + addedAt + '-' + (++nextId);
        const row = node('fieldset', 'stage-fields');
        const legend = node('legend', '', '阶段 ' + (stages.length + 1));
        const stageName = Object.assign(node('input', 'input'), { required: true, maxLength: 180, value: saved?.title || '' });
        const condition = Object.assign(node('textarea', 'input'), { maxLength: 2000, value: saved?.gateCondition || '' });
        const state = select(Object.entries(stageStatus), saved?.status || 'pending');
        const checks = [];
        const checkRows = node('div', 'stage-checks');
        const addCheckButton = button('添加检查项', () => addCheck());
        function addCheck(old) {
          const checkRow = node('div', 'config-grid stage-check');
          const title = Object.assign(node('input', 'input'), { required: true, maxLength: 180, value: old?.title || '' });
          const kind = select(Object.entries(checkKinds), old?.kind || 'review');
          const check = { id: old?.id || 'check-' + addedAt + '-' + (++nextId), title, kind };
          checks.push(check);
          const position = checks.length;
          checkRow.append(field('检查项 ' + position + ' 名称', title), field('检查项 ' + position + ' 类型', kind));
          if (!old) checkRow.append(button('移除新检查项', () => {
            checks.splice(checks.indexOf(check), 1);
            checkRow.remove();
            addCheckButton.hidden = false;
          }));
          checkRows.append(checkRow);
          addCheckButton.hidden = checks.length >= 30;
          if (!old) title.focus();
        }
        const stage = { id, name: stageName, state, condition, checks };
        stages.push(stage);
        row.append(legend, field('阶段名称', stageName), field('阶段状态', state), field('前置条件', condition), checkRows, addCheckButton);
        if (!saved) row.append(button('移除新阶段', () => {
          stages.splice(stages.indexOf(stage), 1);
          row.remove();
          addStageButton.hidden = false;
          updateActive();
        }));
        stageRows.append(row);
        saved?.checks?.forEach(addCheck);
        stageName.addEventListener('input', updateActive);
        addStageButton.hidden = stages.length >= 30;
        updateActive();
        if (!saved) stageName.focus();
      }

      const addStageButton = button('添加阶段', () => addStage(), 'btn');
      goal?.stages.forEach(addStage);
      active.value = goal?.currentStageId || '';
      form.append(field('主题名称', name), field('目标', objective), field('下一步', nextStep), field('当前阶段', active),
        node('p', 'side-note', '阶段完成需通过对应的检查。作品登记时可关联阶段和检查项。'), stageRows, addStageButton);
      formActions(form, '保存主题', async () => {
        if (!name.value.trim() || stages.some((row) =>
          !row.name.value.trim() || row.checks.some((check) => !check.title.value.trim()))) {
          throw new Error('请输入主题、阶段和检查项的名称。');
        }
        const result = await bridge.request({
          op: 'save_theme', expectedRevision, themeId: theme?.id,
          title: name.value.trim(), bindThreadId: bindThread?.id,
          goal: {
            objective: objective.value.trim(), nextStep: nextStep.value.trim(), currentStageId: active.value || undefined,
            stages: stages.map((row) => ({
              id: row.id, title: row.name.value.trim(), status: row.state.value, gateCondition: row.condition.value.trim() || undefined,
              checks: row.checks.map((check) => ({ id: check.id, title: check.title.value.trim(), kind: check.kind.value })),
            })),
          },
        });
        await load();
        const id = result.theme?.id || result.themeId || theme?.id || board.threads.find((item) => item.id === bindThread?.id)?.themeId;
        if (id) showTheme(id);
        notice(bindThread ? '已新建主题并锁定此会话归属。' : '已保存主题。');
      }, () => form.remove());
      holder.replaceChildren(form);
      name.focus();
    }

    function showTheme(id) {
      const theme = board.themes.find((item) => item.id === id);
      if (!theme) return closeInspector();
      openedTheme = id;
      const panel = inspector(theme.title);
      const threads = board.threads.filter((thread) => thread.themeId === theme.id);
      const artifacts = themeArtifacts(theme);
      const workIds = new Set(theme.work.map((item) => typeof item === 'string' ? item : item.id));
      const works = board.works.filter((work) => workIds.has(work.workId) ||
        threads.some((thread) => thread.id === work.threadId || thread.id === work.sourceThreadId));
      const known = new Set(works.map((work) => work.workId));
      works.push(...theme.work.filter((item) => !known.has(item.id)).map((item) =>
        ({ ...item, link: item.deepLinkUrl, workerId: item.ownerCatId })));
      const goals = node('div', 'goal-overview');
      const stage = theme.goal?.stages?.find((item) => item.id === theme.goal?.currentStageId);
      for (const [name, value] of [['目标', theme.goal?.objective], ['当前阶段', stage?.title], ['下一步', theme.goal?.nextStep]]) {
        if (value) goals.append(node('strong', '', name), node('span', '', value));
      }
      const actions = node('div', 'btn-row');
      const editor = node('div', '');
      const add = button('登记作品', () => artifactEditor(editor, theme), 'btn');
      actions.append(button('追问此主题', () => ask('关于主题「' + theme.title + '」，我想了解：'), 'btn primary'),
        button('编辑目标', () => goalEditor(theme, editor)), add);
      panel.append(label(themeState(theme)), metadata([theme.verifiedAt && '最近核对 ' + timeLabel(theme.verifiedAt)]), goals, actions, editor);
      if (theme.goal?.stages?.length) {
        const stages = theme.goal.stages.map((item) => listRow(item.title,
          [item.gateCondition, ...(item.checks || []).map((check) => check.title + '（' + checkKinds[check.kind || 'review'] + '）')]
            .filter(Boolean).join(' · '), node('span', 'tag', stageStatus[item.status])));
        panel.append(section('阶段与前置条件', ...stages));
      }
      if (theme.blockers.length) panel.append(section('阻塞与待处理', ...theme.blockers.map((item) => note(sourceTitle(item)))));
      panel.append(section('重点作品 · ' + artifacts.length, ...(artifacts.length
        ? artifacts.map((item) => artifactRow(item, () => showArtifact(item, () => inspector('作品预览', () => showTheme(id)))))
        : [note('这个主题还没有登记作品。')])));
      panel.append(section('关联会话 · ' + threads.length, ...(threads.length ? threads.map((thread) =>
        listRow(thread.title, [scope[thread.scope], status[thread.status],
          thread.lastActiveAt && '最近活动 ' + timeLabel(thread.lastActiveAt)].filter(Boolean).join(' · '), threadActions(thread, theme),
        [node('span', 'tag', thread.binding.mode === 'owner_locked' ? '已锁定归属' : '自动归类')])) : [note('暂无关联会话。')])));
      if (works.length) panel.append(section('跟进工作', workTable(works)));
      const refs = [...theme.prs, ...theme.issues].map(sourceTitle).filter(Boolean);
      if (refs.length) panel.append(section('PR 与 Issue', ...refs.map(note)));
    }

    function presentMessages(holder, messages, thread) {
      if (thread?.link) holder.append(button('复制原会话链接', () => copyThread(thread.link)));
      if (!messages?.length) return;
      const list = node('div', 'related-messages');
      for (const message of messages.slice(-12).reverse()) {
        const item = node('article', 'msg-mini');
        item.append(node('div', 'msg-mini-who', message.from + ' · ' + timeLabel(message.at)), node('div', '', message.text));
        list.append(item);
      }
      holder.append(list);
    }

    async function showThread(id, themeId) {
      const thread = board.threads.find((item) => item.id === id);
      if (!thread) return;
      const panel = inspector(thread.title, () => showTheme(themeId));
      const view = node('div', '');
      panel.append(view);
      view.append(metadata([thread.binding.mode === 'owner_locked' ? '已锁定归属' : '自动归类',
        thread.recommendation?.title && '系统建议 ' + thread.recommendation.title, thread.binding.note]));
      const form = node('form', 'edit-form');
      const target = select(board.themes.map((theme) => [theme.id, theme.title]), thread.themeId);
      const reason = node('input', 'input');
      reason.maxLength = 300;
      reason.value = thread.binding.note || '';
      form.append(field('关联主题', target), field('归属备注', reason));
      const saveBinding = async (values) => {
        await bridge.request({ op: values.mode ? 'restore_theme' : 'bind_theme', expectedRevision: board.revision, threadId: thread.id, ...values });
        await load();
        const latest = board.threads.find((item) => item.id === thread.id);
        showTheme(latest?.themeId || themeId);
        notice(values.mode ? '已恢复自动归类。' : '已锁定会话归属。');
      };
      formActions(form, '保存并锁定', () => saveBinding({ themeId: target.value, note: reason.value.trim() || undefined }));
      const actions = node('div', 'btn-row');
      const split = node('div', '');
      actions.append(button('拆成独立主题', () => goalEditor(null, split, thread)));
      if (thread.binding.mode === 'owner_locked') {
        actions.append(button('恢复自动归类', () => saveBinding({ mode: 'auto_suggested' })));
      }
      view.append(form, actions, split);
      const evidence = section('来源会话', note('正在读取原会话…'));
      view.append(evidence);
      try {
        const detail = await bridge.request({ op: 'thread_detail', threadId: thread.id });
        evidence.lastElementChild.remove();
        presentMessages(evidence, detail.messages, detail.thread);
        if (!detail.messages?.length) evidence.append(note('暂无可显示的会话消息。'));
      } catch (error) {
        evidence.lastElementChild.textContent = error.message;
        if (thread.deepLinkUrl) evidence.append(button('复制原会话链接', () => copyThread(thread.deepLinkUrl)));
      }
    }

    function textPreview(text) {
      return node('pre', 'artifact-text', text);
    }

    function htmlPreview(source) {
      const preview = node('div', 'artifact-html');
      const parsed = new DOMParser().parseFromString(source, 'text/html');
      const discard = new Set(['script', 'style', 'template', 'head', 'svg', 'canvas', 'iframe', 'object', 'embed', 'input', 'select', 'textarea', 'link', 'form', 'meta', 'img', 'video', 'audio']);
      const safe = new Set(['article', 'section', 'main', 'div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ol', 'ul', 'li', 'pre',
        'code', 'strong', 'em', 'b', 'i', 'mark', 'small', 'hr', 'br', 'blockquote', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'dl', 'dt', 'dd']);
      function copy(parent, original) {
        if (original.nodeType === Node.TEXT_NODE) {
          parent.append(document.createTextNode(original.textContent));
        } else if (original.nodeType === Node.ELEMENT_NODE && !discard.has(original.localName)) {
          const element = safe.has(original.localName) ? node(original.localName, '') : parent;
          for (const child of original.childNodes) copy(element, child);
          if (element !== parent) parent.append(element);
        }
      }
      for (const child of parsed.body.childNodes) copy(preview, child);
      if (!preview.textContent.trim()) return textPreview(source);
      return preview;
    }

    function artifactPreview(format, preview) {
      if (preview == null) return note('这个版本没有可用的预览。');
      if (format === 'html') {
        const container = node('div', '');
        const source = node('details', 'artifact-source');
        source.append(node('summary', '', '查看 HTML 源文'), textPreview(preview));
        container.append(htmlPreview(preview), source);
        return container;
      }
      if (format === 'ppt') {
        const deck = node('div', 'slides');
        let page = 0;
        const slide = node('article', 'slide');
        const nav = node('div', 'btn-row slide-nav');
        const pages = node('span', 'tag');
        const previous = Object.assign(node('button', 'btn', '上一页'), { type: 'button' });
        const next = Object.assign(node('button', 'btn', '下一页'), { type: 'button' });
        function drawPage() {
          const value = preview[page];
          slide.replaceChildren(node('h3', '', value?.title || ''), node('p', 'slide-text', value?.text || ''));
          pages.textContent = preview.length ? (page + 1) + ' / ' + preview.length : '暂无页面';
          previous.disabled = page === 0;
          next.disabled = page >= preview.length - 1;
        }
        previous.addEventListener('click', () => { page -= 1; drawPage(); });
        next.addEventListener('click', () => { page += 1; drawPage(); });
        nav.append(previous, pages, next);
        deck.append(slide, nav);
        drawPage();
        return deck;
      }
      if (format === 'table') {
        const table = node('table', 'board-table');
        if (!preview.length) return note('这个版本没有表格数据。');
        const header = table.createTHead().insertRow();
        header.append(...preview[0].map((value) => node('th', '', value)));
        const body = table.createTBody();
        for (const values of preview.slice(1)) {
          body.insertRow().append(...values.map((value) => node('td', '', value)));
        }
        return table;
      }
      if (format === 'markdown') {
        const article = node('div', 'artifact-markdown');
        for (const block of preview.trim().split(/\r?\n\s*\r?\n/)) {
          if (/^#{1,6}\s/.test(block) && !block.includes('\n')) {
            const split = block.indexOf(' ');
            article.append(node('h' + split, '', block.slice(split + 1)));
          } else article.append(node('p', '', block));
        }
        return article;
      }
      return textPreview(preview);
    }

    async function showArtifact(item, inspect, version = item.version, historyMode = false) {
      const holder = inspect();
      const content = node('div', 'artifact-detail');
      holder.append(content);
      content.append(note('正在读取作品版本…'));
      const detail = await bridge.request({ op: 'artifact_detail', id: item.id, version }).catch((error) => {
        content.replaceChildren(note(error.message));
      });
      if (!detail || !content.isConnected) return;
      const { artifact } = detail;
      content.replaceChildren(node('h3', 'artifact-title', artifact.title),
        metadata([formats[artifact.format], '版本 ' + artifact.version, reviewStatus[artifact.reviewStatus], artifact.updatedAt && timeLabel(artifact.updatedAt)]));
      if (artifact.summary) content.append(note(artifact.summary));
      content.append(section(artifact.format === 'html' ? '只读预览' : '作品预览', artifactPreview(artifact.format, detail.preview)));
      const actions = node('div', 'btn-row');
      const editor = node('div', '');
      actions.append(button('带此作品回指挥台追问', () => ask('关于《' + artifact.title + '》版本 ' + artifact.version + '，我想了解：'), 'btn'));
      if (!historyMode && board) actions.append(button('登记新版本', () =>
        artifactEditor(editor, board.themes.find((theme) => theme.id === artifact.themeId), artifact,
          (registered) => showArtifact(registered, inspect))));
      if (artifact.sourceRef && !detail.thread?.link) {
        actions.append(button('复制作品来源', async () => {
          await bridge.copy(artifact.sourceRef);
          notice('已复制作品来源。');
        }));
      }
      content.append(actions, editor);
      if (!historyMode && (artifact.reviewStatus === 'pending' || artifact.reviewStatus === 'deferred')) {
        const opinion = node('textarea', 'input');
        const choices = node('div', 'btn-row');
        const decisions = artifact.reviewStatus === 'deferred'
          ? [['恢复审阅', null]] : [['确认这份作品', 'approved'], ['退回修订', 'changes_requested'], ['暂缓', 'deferred']];
        for (const [title, decision] of decisions) {
          choices.append(button(title, async () => {
            await bridge.request({ op: decision ? 'decide_artifact' : 'resume_artifact_review',
              id: artifact.id, version: artifact.version, expectedRevision: artifact.revision, decision: decision || undefined,
              note: decision ? opinion.value.trim() || undefined : undefined });
            await Promise.all([load(), refresh()]);
            await showArtifact(artifact, inspect);
            notice('已记录作品审阅决定。');
          }, decision === 'approved' ? 'btn primary' : 'btn'));
        }
        content.append(section('审阅决定', ...(artifact.reviewStatus === 'pending' ? [field('审阅意见', opinion)] : []), choices));
      }
      if (artifact.sourceRef) content.append(metadata(['来源 ' + artifact.sourceRef]));
      if (artifact.decidedAt) content.append(metadata([
        '审阅于 ' + timeLabel(artifact.decidedAt), artifact.note,
        artifact.receipt ? '已回写来源会话' : artifact.threadId ? '等待回写来源会话' : null,
      ]));
      if (detail.thread || detail.messages?.length) {
        const evidence = section('来源会话');
        presentMessages(evidence, detail.messages, detail.thread);
        content.append(evidence);
      }
      if (detail.history?.length) {
        const histories = detail.history.map((entry) => listRow('版本 ' + entry.version,
          [reviewStatus[entry.reviewStatus], entry.updatedAt && timeLabel(entry.updatedAt), entry.note].filter(Boolean).join(' · '),
          button('查看版本 ' + entry.version, () => showArtifact(item, inspect, entry.version, entry.version !== item.version))));
        content.append(section('版本记录', ...histories));
      }
    }

    function artifactEditor(holder, theme, existing, after) {
      const form = node('form', 'edit-form');
      const title = node('input', 'input');
      const version = node('input', 'input');
      const source = node('input', 'input');
      const summary = node('textarea', 'input');
      title.required = version.required = source.required = true;
      title.maxLength = 300;
      version.maxLength = 200;
      source.maxLength = 500;
      title.value = existing?.title || '';
      source.value = existing?.sourceRef || '';
      source.readOnly = Boolean(existing);
      summary.value = existing?.summary || '';
      summary.maxLength = 4000;
      const kind = select(Object.entries(formats), existing?.format || 'markdown');
      const review = select([['', '仅登记'], ['plan', '方案'], ['prototype', '原型'], ['release', '交付验收']], existing?.reviewKind || '');
      const topic = select([['', '未选择'], ...board.themes.map((item) => [item.id, item.title])], theme?.id || existing?.themeId || '');
      const thread = select([['', '未选择'], ...board.threads.map((item) => [item.id, item.title])], existing?.threadId || '');
      const stage = select([], '');
      const check = select([], '');
      function updateOptions() {
        const theme = board.themes.find((item) => item.id === topic.value);
        const stages = theme?.goal?.stages || [];
        const previous = stage.value || existing?.stageId;
        stage.replaceChildren(...select([['', '未关联'], ...stages.map((item) => [item.id, item.title])], '').children);
        stage.value = stages.some((item) => item.id === previous) ? previous : '';
        stage.disabled = !stages.length;
        updateChecks();
      }
      function updateChecks() {
        const checks = board.themes.find((item) => item.id === topic.value)?.goal?.stages.find((item) => item.id === stage.value)?.checks || [];
        const previous = check.value || existing?.checkId;
        check.replaceChildren(...select([['', '未关联'], ...checks.map((item) => [item.id, item.title])], '').children);
        check.value = checks.some((item) => item.id === previous) ? previous : '';
        check.disabled = !checks.length;
      }
      topic.addEventListener('change', updateOptions);
      stage.addEventListener('change', updateChecks);
      updateOptions();
      const preview = node('textarea', 'input preview-input');
      preview.required = true;
      const file = Object.assign(node('input', 'input'), { type: 'file', accept: '.html,.htm,.md,.markdown' });
      file.addEventListener('change', () => {
        const selected = file.files[0];
        if (!selected) return;
        if (selected.size > 720000) {
          file.value = '';
          notice('文件超出作品预览限制。', true);
          return;
        }
        void selected.text().then((text) => {
          kind.value = /\.html?$/i.test(selected.name) ? 'html' : 'markdown';
          preview.value = text;
          describeFormat();
        }).catch((error) => notice(error.message, true));
      });
      const hint = note('');
      function describeFormat() {
        hint.textContent = kind.value === 'table' ? '表格请粘贴每列为文本的二维 JSON 数组，首行为表头。'
          : kind.value === 'ppt' ? '演示稿请粘贴 JSON 数组，每页包含 title 和 text。' : '粘贴这个版本的作品正文。';
      }
      kind.addEventListener('change', describeFormat);
      describeFormat();
      const fields = node('div', 'config-grid');
      fields.append(field('作品标题', title), field('版本', version), field('格式', kind), field('审阅类型', review),
        field('所属主题', topic), field('原会话', thread), field('目标阶段', stage), field('检查项', check));
      form.append(fields, field('来源链接或引用', source), field('摘要', summary),
        field('从本机选择 HTML 或 Markdown', file), field('预览内容', preview), hint);
      formActions(form, existing ? '登记新版本' : '登记作品', async () => {
        let body = preview.value.trim();
        if (['ppt', 'table'].includes(kind.value)) {
          try { body = JSON.parse(body); }
          catch { throw new Error('预览不是有效的 JSON，请按提示格式填写。'); }
        }
        const result = await bridge.request({
          op: 'register_artifact', title: title.value.trim(), sourceRef: source.value.trim(), version: version.value.trim(),
          format: kind.value, summary: summary.value.trim() || undefined, threadId: thread.value || undefined,
          themeId: topic.value || undefined, preview: body, reviewKind: review.value || undefined,
          expectedRevision: existing?.revision,
          workId: existing?.workId, stageId: stage.value || undefined, checkId: check.value || undefined,
        });
        await Promise.all([load(), refresh()]);
        form.remove();
        const registered = result.artifact;
        if (registered) {
          if (after) await after(registered);
          else if ($('board').hidden) await openWorks($('open-works'));
          else if (theme) showTheme(theme.id);
          else await showArtifact(registered, () => inspector('作品预览'));
        }
        notice('已登记作品版本。');
      }, () => form.remove());
      holder.replaceChildren(form);
      title.focus();
    }

    async function openWorks(trigger) {
      const holder = openDrawer('作品', trigger);
      const controls = node('div', 'btn-row');
      const list = node('div', 'work-list');
      const edit = node('div', '');
      const search = node('input', 'input board-search');
      search.type = 'search';
      search.placeholder = '搜索作品、版本、主题';
      search.setAttribute('aria-label', '搜索作品');
      holder.append(note('正在读取作品…'));
      await load();
      if (!holder.isConnected) return;
      function listing() {
        drawArtifacts(list, (item) => showArtifact(item, () => openDrawer(item.title, trigger, () => openWorks(trigger))),
          listing, search.value.trim().toLocaleLowerCase());
      }
      controls.append(button('登记作品', () => artifactEditor(edit), 'btn'));
      search.addEventListener('input', listing);
      holder.replaceChildren(controls, edit, search, list);
      listing();
    }

    function bind() {
      $('board-tabs').addEventListener('click', (event) => {
        const control = event.target.closest('[data-tab]');
        if (!control) return;
        tab = control.dataset.tab;
        Array.from($('board-tabs').children).forEach((item) => item.removeAttribute('aria-current'));
        control.setAttribute('aria-current', 'page');
        closeInspector();
        draw();
      });
      $('board-search').addEventListener('input', draw);
      $('board-refresh').replaceWith(Object.assign(button('刷新', async () => {
        await load();
        if (openedTheme) showTheme(openedTheme);
        notice('已刷新看板。');
      }), { id: 'board-refresh' }));
    }

    function show() {
      if (!board) $('board-list').replaceChildren(note('正在读取看板…'));
      return load();
    }

    return { bind, show, openWorks, showArtifact };
  };
})();
