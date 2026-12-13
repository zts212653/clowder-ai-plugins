const clone = value => JSON.parse(JSON.stringify(value));
const threadIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

/** The Host projects a session URL; the iframe forwards only the pure thread ID
 * and the Host builds `/thread/<id>` on its own origin. Accept only the exact
 * Host shape: http(s) origin plus `/thread/<id>`, no credentials, query, hash,
 * backslash, percent-encoding, dot segments or extra path. */
export function analysisThreadId(url) {
  if (typeof url !== 'string' || !url || url.length > 2048) return undefined;
  if (/[\s\u0000-\u001f\u007f-\u009f\\%?#]/u.test(url)) return undefined;
  if (/\/\.{1,2}(?:\/|$)/u.test(url)) return undefined;
  try {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return undefined;
    if (!target.hostname || target.username || target.password || target.search || target.hash) return undefined;
    const match = /^\/thread\/([^/]+)$/u.exec(target.pathname);
    if (!match || !threadIdPattern.test(match[1])) return undefined;
    return match[1];
  } catch { return undefined; }
}

export function createPanel({
  document, window, call, bridge, reportPreview, crypto, setTimeout: schedule = setTimeout, clearTimeout: cancel = clearTimeout,
}) {
  const app = document.getElementById('app');
  const state = {
    stage: 'edit', busy: false, error: '', notice: '',
    settings: { project: '', issueCreateUrl: '' },
    feedbackId: undefined, revision: undefined,
    report: { kind: 'bug', title: '', body: '', attachments: [] },
    draft: undefined, items: [], clients: [], clientId: '',
    analysis: undefined, material: '', hash: '', dirty: false,
  };
  let poll;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  }
  const note = (text, className = 'hint') => el('p', { text, className });
  const button = (label, action, style = 'secondary', disabled = false) =>
    el('button', { type: 'button', text: label, className: style, disabled: disabled || state.busy, onClick: () => run(action) });
  const heading = (text, level = 2) => el(`h${level}`, { text });

  function stripKind(title) { return String(title ?? '').replace(/^(?:bug|feat):\s*/i, ''); }
  function reportText() { return `${state.report.title}\n\n${state.report.body}`; }
  function statusLabel(item) {
    return item.status === 'ready' ? '分析完成' : item.status === 'analyzing' ? '分析中' : '草稿';
  }

  function applyBootstrap(value) {
    state.settings = value.settings ?? state.settings;
    state.clients = Array.isArray(value.clients) ? value.clients : [];
    state.items = Array.isArray(value.items) ? value.items : [];
    state.draft = value.draft;
    state.feedbackId = value.draft?.id;
    state.revision = value.revision;
    if (value.draft) {
      state.report = clone(value.draft.report);
      state.clientId = value.draft.clientId ?? state.clients[0]?.id ?? '';
      state.dirty = false;
    } else {
      state.report = { kind: 'bug', title: '', body: '', attachments: [] };
      state.clientId = state.clients[0]?.id ?? '';
    }
    // A session is trusted only when bootstrap binds it to an actual draft.
    state.analysis = value.draft ? value.analysis : undefined;
    state.material = state.analysis?.material ?? '';
    state.hash = state.analysis?.hash ?? '';
    // Judge the stage from the state the panel actually trusts, so bootstrap
    // without a draft ignores any projected analysis it did not bind.
    const analysisState = state.analysis?.state;
    state.stage = analysisState && analysisState !== 'ready' ? 'analysis' : 'edit';
    if (analysisState === 'ready') state.notice = '已有一条分析报告，可在编辑页采用并检查。';
    if (['preparing', 'starting', 'running', 'blocked'].includes(analysisState)) schedulePoll();
  }

  async function save() {
    const value = await call({
      op: 'save', feedbackId: state.feedbackId, revision: state.revision,
      clientId: state.clientId || undefined, report: state.report,
    });
    state.feedbackId = value.draft.id;
    state.revision = value.revision;
    state.draft = value.draft;
    state.report = clone(value.draft.report);
    state.dirty = false;
    state.items = value.items ?? state.items;
    state.notice = '草稿已保存并脱敏';
    return value;
  }
  async function saveIfNeeded() {
    if (!state.dirty && state.feedbackId) return;
    await save();
  }

  async function startNew() {
    cancel(poll);
    await call({ op: 'new' });
    Object.assign(state, {
      stage: 'edit', busy: false, error: '', notice: '已新建空白草稿',
      feedbackId: undefined, revision: undefined, draft: undefined,
      report: { kind: 'bug', title: '', body: '', attachments: [] },
      analysis: undefined, material: '', hash: '', dirty: false,
    });
    render();
  }
  async function loadDraft(id) {
    cancel(poll);
    const value = await call({ op: 'bootstrap', feedbackId: id });
    applyBootstrap(value);
    state.error = '';
    state.notice = state.stage === 'analysis' ? '已打开草稿。请检查脱敏材料后选择成员发送。' : '已打开草稿';
    render();
  }
  async function refreshHistory() {
    state.items = (await call({ op: 'history' })).items;
    state.stage = 'history';
    state.error = '';
    render();
  }
  async function deleteDraft(id, revision) {
    if (window.confirm && !window.confirm('删除此草稿？')) return;
    const value = await call({ op: 'delete-draft', feedbackId: id, revision, confirmed: true });
    state.items = value.items;
    if (state.feedbackId === id) {
      state.feedbackId = undefined; state.revision = undefined; state.draft = undefined;
      state.report = { kind: 'bug', title: '', body: '', attachments: [] };
      state.analysis = undefined; state.material = ''; state.hash = '';
    }
    state.notice = '草稿已删除';
    render();
  }

  async function prepare() {
    await saveIfNeeded();
    if (!state.clientId) throw new Error('请选择可用的分析成员，或直接手动填写');
    const value = await call({
      op: 'prepare-analysis', feedbackId: state.feedbackId, revision: state.revision, clientId: state.clientId,
    });
    state.analysis = value.analysis;
    state.material = value.material;
    state.hash = value.hash;
    state.stage = 'analysis';
    state.notice = '分析材料已准备。请检查脱敏材料后再开始分析。';
    render();
    return value;
  }
  async function analyze() {
    if (!state.hash) throw new Error('请先准备并检查分析材料');
    const value = await call({
      op: 'analyze', feedbackId: state.feedbackId, clientId: state.clientId, hash: state.hash, confirmed: true,
    });
    state.analysis = value.analysis;
    state.stage = 'analysis';
    state.notice = '分析请求已发送，完成后会显示报告。';
    schedulePoll();
    render();
    return value;
  }
  async function refreshAnalysis() {
    if (!state.feedbackId) return;
    // Bind the request to the draft and run that are current when it leaves.
    // A late answer must not overwrite a switched/new/deleted draft or a stop.
    const feedbackId = state.feedbackId;
    const current = state.analysis;
    const value = await call({ op: 'analysis-status', feedbackId });
    if (state.feedbackId !== feedbackId || state.analysis !== current) return undefined;
    state.analysis = value.analysis;
    if (state.analysis?.state === 'ready') {
      state.report.title = state.analysis.title;
      state.report.body = state.analysis.body;
      state.dirty = true;
      state.stage = 'review';
      state.notice = '分析完成，报告已填入。请检查脱敏内容并保存后，再打开 CodeHub。';
      cancel(poll);
    } else if (['failed', 'cancelled', 'interrupted'].includes(state.analysis?.state)) {
      state.error = state.analysis.error ?? '分析已停止，草稿仍保留。';
      state.stage = 'analysis';
      cancel(poll);
    }
    render();
    return state.analysis;
  }
  function schedulePoll() {
    cancel(poll);
    if (state.stage !== 'analysis') return;
    poll = schedule(() => {
      void refreshAnalysis().catch(() => undefined).finally(() => {
        if (state.stage === 'analysis' && ['preparing', 'starting', 'running', 'blocked'].includes(state.analysis?.state)) schedulePoll();
      });
    }, 1500);
  }
  async function applyAnalysis() {
    if (state.analysis?.state !== 'ready') return;
    state.report.title = state.analysis.title;
    state.report.body = state.analysis.body;
    state.dirty = true;
    state.stage = 'review';
    state.notice = '已采用分析报告，请检查后保存。';
    render();
  }
  async function cancelAnalysis() {
    const value = await call({ op: 'cancel-analysis', feedbackId: state.feedbackId });
    state.analysis = value.analysis;
    state.stage = 'analysis';
    state.notice = '已停止等待，草稿已保留；分析对话可在宿主中查看。';
    cancel(poll);
    render();
  }

  async function copy(value, message) {
    let receipt;
    try { receipt = await bridge('clipboard.text', value); }
    catch { receipt = undefined; }
    if (receipt !== true) throw new Error('复制失败：宿主未确认写入剪贴板，请手动选择并复制');
    state.notice = message;
    render();
  }
  async function copyTitle() { await saveIfNeeded(); await copy(state.report.title, '已复制标题'); }
  async function copyBody() { await saveIfNeeded(); await copy(state.report.body, '已复制报告正文'); }
  async function copyReport() { await saveIfNeeded(); await copy(reportText(), '已复制完整报告'); }
  async function copyCreateUrl() {
    await copy(state.settings.issueCreateUrl, '已复制 CodeHub 新建页地址；链接不含正文或截图。');
  }
  async function copyAnalysisLink() {
    const url = state.analysis?.threadUrl;
    if (!state.feedbackId || !analysisThreadId(url)) throw new Error('当前没有可复制的分析会话链接');
    await copy(url, '已复制分析会话链接');
  }
  /** Only the Host-projected analysis threadUrl can yield the pure thread ID.
   * The URL itself is never sent: the Host rebuilds `/thread/<id>` on its own
   * origin, so a local HTTP session opens without widening openUrl's HTTPS-only
   * contract. A direct click calls the bridge before any await. */
  async function openAnalysisSession() {
    const threadId = analysisThreadId(state.analysis?.threadUrl);
    if (!threadId) throw new Error('分析会话链接无法安全提取会话 ID，请复制链接后在宿主打开');
    const opened = await bridge('openThread', threadId);
    if (opened !== true) throw new Error('宿主未确认打开分析会话，请复制链接后在宿主打开');
    state.notice = '已请求宿主打开分析会话。';
    render();
    return 'host';
  }
  /** One compact content-area entry for the Host-projected session of the
   * current draft. The session URL is never a navigation target: open sends
   * only the parsed pure ID through openThread; copy stays a separate click. */
  function sessionRow(openStyle = 'secondary') {
    const url = state.analysis?.threadUrl;
    // Only the current draft with a valid projected thread offers either
    // action; an untrusted URL is never rendered as copyable.
    if (!state.feedbackId || !analysisThreadId(url)) return null;
    return el('div', { className: 'analysis-session', role: 'group', 'aria-label': '分析会话' }, [
      el('span', { className: 'analysis-session-label', text: '分析会话' }),
      button('打开分析会话', openAnalysisSession, openStyle),
      button('复制分析会话链接', copyAnalysisLink, 'secondary'),
    ]);
  }
  /** The stop control belongs to the progress line in the content area. It is a
   * square icon button with an explicit accessible name and tooltip; it only
   * stops local waiting and never claims to terminate a remote execution. */
  function stopControl() {
    return el('button', {
      type: 'button', className: 'stop-icon', text: '■', disabled: state.busy,
      'aria-label': '停止等待，保留草稿', title: '停止等待，保留草稿',
      onClick: () => run(cancelAnalysis),
    });
  }
  /** Degraded fallback: the owner's own draft and the backend error only. The
   * sanitized analysis material is deliberately excluded. */
  function fallbackSummary() {
    const title = stripKind(state.report.title).trim() || '未命名反馈';
    const kind = state.report.kind ?? 'bug';
    const body = String(state.report.body ?? '').trim();
    const error = state.analysis?.error ?? state.error ?? '';
    return [
      '> **摘要稿（未排查）**',
      '',
      '> 分析未完成。以下仅为你的草稿摘要，尚未定位或排查，不能作为诊断结论。',
      '',
      `# ${kind}: ${title}`,
      '',
      body || '（没有正文）',
      '',
      '## 分析状态',
      '',
      error ? `分析未完成：${error}` : '分析未完成，草稿已保留。',
      '',
    ].join('\n');
  }
  async function copyFallbackSummary() {
    await copy(fallbackSummary(), '已复制摘要（未排查）');
  }
  async function exportFallbackSummary() {
    const receipt = await bridge('download', {
      filename: 'feedback-summary-unchecked.md', text: fallbackSummary(), mediaType: 'text/markdown; charset=utf-8',
    });
    if (receipt !== true) throw new Error('宿主未确认导出摘要，请改用复制');
    state.notice = '已导出摘要（未排查）';
    render();
  }
  /** The preview's member choice is the final consent to send. If it differs
   * from the prepared member, re-prepare first so the confirmed hash and the
   * backend's stored catId always belong to the clicked member. */
  async function startAnalysis(clientId) {
    if (!clientId) throw new Error('请选择分析成员');
    const preparedFor = state.analysis?.clientId;
    const sameMember = preparedFor === undefined ? state.clientId === clientId : preparedFor === clientId;
    if (!state.hash || !sameMember) {
      state.clientId = clientId;
      await prepare();
    } else {
      state.clientId = clientId;
    }
    return analyze();
  }

  /** Runs only from a direct user click. The URL is the validated configured
   * create page; no title, body, screenshot, token or query is appended. The
   * Host's openUrl bridge is the only navigation path: an iframe window.open
   * with noopener can report null and cause a duplicate tab. Failure must not
   * fall back to writing the clipboard behind the user's back. */
  async function openIssue() {
    const url = state.settings.issueCreateUrl;
    if (!url) throw new Error('尚未配置 CodeHub 新建页地址');
    // Send the bridge request before any await so the host still sees the
    // user's click. Observe the receipt immediately: an early rejection must
    // not become unhandled while a slow draft save is still pending.
    const opening = bridge('openUrl', url).then(
      opened => ({ opened }),
      error => ({ error }),
    );
    let saveError;
    try { await saveIfNeeded(); } catch (error) { saveError = error; }
    const receipt = await opening;
    if (receipt.error) throw new Error(`未确认打开 CodeHub 新建页：${receipt.error?.message || String(receipt.error)}`);
    if (receipt.opened !== true) throw new Error('宿主未确认打开 CodeHub 新建页，请改用复制链接或手动打开');
    state.notice = '已请求宿主在新的浏览器标签页打开 CodeHub 新建页。请粘贴报告并手动填写、提交。';
    if (saveError) state.error = `新建页已请求打开，但草稿保存失败：${saveError?.message || '未知错误'}`;
    render();
    return 'host';
  }

  function run(action) {
    if (state.busy) return Promise.resolve();
    state.busy = true; state.error = ''; state.notice = ''; render();
    // Invoke synchronously so a click that opens a Host tab/window still runs
    // inside the user's activation, before any await or microtask boundary.
    let result;
    try { result = action(); } catch (error) { result = Promise.reject(error); }
    return Promise.resolve(result).catch(error => {
      state.error = error?.message || '操作未完成，草稿仍保留';
    }).finally(() => { state.busy = false; render(); });
  }

  function typeField() {
    return el('fieldset', { className: 'feedback-types' }, [
      el('legend', { text: '类型' }),
      ...[['bug', '问题单'], ['feat', '建议单']].map(([value, label]) => el('label', {}, [
        el('input', {
          type: 'radio', name: 'feedback-kind', value, checked: (state.report.kind ?? 'bug') === value, disabled: state.busy,
          onChange: () => {
            state.report.kind = value;
            state.report.title = `${value}: ${stripKind(state.report.title)}`;
            state.dirty = true;
            render();
          },
        }),
        el('span', { text: label }),
      ])),
    ]);
  }
  function titleField() {
    return el('label', { className: 'field' }, [
      el('span', { className: 'label', text: '标题' }),
      el('input', {
        id: 'feedback-title', type: 'text', value: state.report.title, maxLength: 200, disabled: state.busy,
        placeholder: '留空时根据正文生成',
        onInput: event => { state.report.title = event.target.value; state.dirty = true; },
      }),
    ]);
  }
  function bodyField() {
    return el('label', { className: 'field body-field' }, [
      el('span', { className: 'label', text: '问题或建议' }),
      el('textarea', {
        id: 'feedback-body', value: state.report.body, maxLength: 100000, disabled: state.busy,
        placeholder: '描述现象、复现步骤或期望功能。请不要填写密码、令牌或隐私信息。',
        onInput: event => { state.report.body = event.target.value; state.dirty = true; },
      }),
    ]);
  }
  function analysisSettings() {
    if (!state.clients.length) {
      return note('当前没有可用的本地成员，可直接保存草稿并手动打开 CodeHub 填写。', 'notice');
    }
    const select = el('select', {
      id: 'analysis-member', 'aria-label': '分析成员', disabled: state.busy,
      onChange: event => {
        state.clientId = event.target.value;
        state.analysis = undefined; state.material = ''; state.hash = '';
      },
    }, state.clients.map(client => el('option', { value: client.id, text: `${client.label} · ${client.model}` })));
    select.value = state.clientId;
    return el('label', { className: 'field' }, [
      el('span', { className: 'label', text: '分析成员（用于准备材料）' }),
      select,
      el('span', { className: 'hint', text: '这一步只准备材料，不会发送；预览后选择成员才开始分析。' }),
    ]);
  }

  function render() {
    const content = el('section', { className: 'content' });
    const footer = el('footer');
    app.replaceChildren();
    app.dataset.stage = state.stage;
    app.append(el('header', {}, [
      el('div', {}, [
        el('h1', { text: 'CodeHub 问题反馈' }),
        note('整理问题或建议单草稿，检查脱敏报告后由你手动打开 CodeHub 填写。'),
      ]),
      el('div', { className: 'feedback-nav' }, [
        button('新建草稿', startNew, 'text'),
        el('button', { type: 'button', className: 'secondary', text: '草稿记录', disabled: state.busy, onClick: () => run(refreshHistory) }),
      ]),
    ]));
    if (state.error) content.append(el('p', { role: 'alert', className: 'error', text: state.error }));
    if (state.notice) content.append(el('p', { role: 'status', className: 'hint', text: state.notice }));

    if (state.stage === 'history') {
      const list = state.items.length ? el('div', { className: 'history-list' }, state.items.map(item => el('article', { className: 'history-item' }, [
        el('div', { className: 'history-heading' }, [
          el('h2', { text: item.title }),
          el('span', { className: `status status-${item.status}`, text: statusLabel(item) }),
        ]),
        el('div', { className: 'history-actions' }, [
          button('打开', () => loadDraft(item.id), 'secondary'),
          ...(item.status === 'draft' || item.status === 'ready' ? [button('删除', () => deleteDraft(item.id, item.revision), 'text')] : []),
        ]),
      ]))) : note('还没有草稿。', 'history-empty');
      content.append(list);
      footer.append(button('返回', async () => { state.stage = 'edit'; render(); }, 'text'), button('新建草稿', startNew, 'primary'));
    } else if (state.stage === 'edit') {
      content.append(typeField(), titleField(), bodyField(), analysisSettings());
      if (state.analysis?.state === 'ready') {
        content.append(el('div', { className: 'notice' }, [
          note('已有一份脱敏分析报告。采用后可继续编辑。'),
          button('采用分析报告', applyAnalysis, 'secondary'),
        ]));
      }
      const editSession = sessionRow();
      if (editSession) content.append(editSession);
      footer.append(
        el('span', { className: 'save-status', text: state.dirty ? '草稿有未保存修改' : state.feedbackId ? '草稿已保存' : '尚未保存' }),
        button('保存草稿', save, 'text'),
        button('预览报告', async () => { await saveIfNeeded(); state.stage = 'review'; state.notice = '请检查脱敏报告。'; render(); }, 'secondary'),
        ...(state.clients.length ? [button('生成分析报告', prepare, 'primary')] : []),
      );
    } else if (state.stage === 'analysis') {
      const running = ['preparing', 'starting', 'running', 'blocked'].includes(state.analysis?.state);
      const failed = ['failed', 'cancelled', 'interrupted'].includes(state.analysis?.state);
      content.append(heading('分析'), note('本地成员可能连接云端模型。文本先在本地脱敏；本插件不收集截图。'));
      content.append(el('details', {}, [
        el('summary', { text: '查看将发送的脱敏材料' }),
        el('textarea', { className: 'material', value: state.material, readOnly: true, 'aria-label': '脱敏分析材料' }),
      ]));
      if (running) content.append(el('div', { className: 'notice analysis-progress', role: 'status' }, [
        el('span', { className: 'analysis-progress-text', text: state.analysis?.progress ?? '分析请求已发送，等待成员开始。' }),
        stopControl(),
      ]));
      if (state.analysis?.state === 'ready') content.append(el('div', { className: 'notice' }, [
        note('分析完成，报告已填入草稿。'),
        button('查看并检查报告', applyAnalysis, 'primary'),
      ]));
      const analysisSession = sessionRow(running || failed ? 'secondary' : 'primary');
      if (analysisSession) content.append(analysisSession);
      // The final explicit member choice after the material preview is the
      // consent to send. Nothing is preselected, so opening or restoring the
      // panel cannot send by itself.
      if (!running && !failed && state.hash && state.clients.length) {
        content.append(el('fieldset', { className: 'analysis-consent' }, [
          el('legend', { text: '选择分析成员（选中即发送）' }),
          note('材料已脱敏。选中任一成员即把这份材料发送给该成员并开始分析；更换成员会先用新成员重新准备同一份材料。不会自动发送。'),
          ...state.clients.map(client => el('label', { className: 'check' }, [
            el('input', {
              type: 'radio', name: 'analysis-member-confirm', value: client.id, disabled: state.busy,
              onChange: () => run(() => startAnalysis(client.id)),
            }),
            el('span', { text: `${client.label} · ${client.model} — 选中将发送${client.id === state.analysis?.clientId ? '（材料已按此成员准备）' : ''}` }),
          ])),
        ]));
      }
      if (failed || state.error) {
        content.append(el('div', { className: 'analysis-fallback' }, [
          ...(state.analysis?.error && state.analysis.error !== state.error
            ? [el('p', { role: 'alert', className: 'error', text: state.analysis.error })] : []),
          note('分析未完成，草稿已保留。下面的摘要未排查，不代表已定位原因，也不能作为诊断结论。', 'notice'),
          el('div', { className: 'analysis-fallback-actions' }, [
            button('复制摘要（未排查）', copyFallbackSummary, 'secondary'),
            button('导出摘要（未排查）', exportFallbackSummary, 'text'),
          ]),
        ]));
      }
      footer.append(button('返回编辑', async () => { cancel(poll); state.stage = 'edit'; render(); }, 'text'));
      if (running) {
        const busy = button('分析中…', () => {}, 'primary', true);
        busy.setAttribute('aria-busy', 'true');
        footer.append(busy);
      } else if (failed) {
        footer.append(button('重新准备材料', prepare, 'primary'));
      } else if (!state.hash) {
        footer.append(button('重新准备材料', prepare, 'primary'));
      } else if (state.analysis?.state !== 'ready') {
        footer.append(button('重新准备材料', prepare, 'text'));
      }
    } else {
      content.className = 'content review-content';
      content.append(el('div', { className: 'review-title' }, [
        el('h2', { text: state.report.title }),
        note('仅正文，不含截图；打开新建页后请自行粘贴并检查。'),
      ]));
      content.append(reportPreview(state.report.body, el));
      const reviewSession = sessionRow();
      if (reviewSession) content.append(reviewSession);
      const main = button('打开 CodeHub 新建页', openIssue, 'primary');
      main.dataset.publish = 'manual';
      footer.append(
        button('返回编辑', async () => { state.stage = 'edit'; render(); }, 'text'),
        button('复制标题', copyTitle, 'text'),
        button('复制正文', copyBody, 'text'),
        button('复制报告', copyReport, 'text'),
        button('复制新建页链接', copyCreateUrl, 'secondary'),
        main,
      );
    }
    app.append(content, footer);
  }

  async function boot() {
    try {
      applyBootstrap(await call({ op: 'bootstrap' }));
      render();
    } catch (error) {
      state.error = error?.message || '反馈面板无法打开';
      render();
    }
  }

  return {
    state, boot, render, save, saveIfNeeded, startNew, loadDraft, refreshHistory, deleteDraft,
    prepare, analyze, refreshAnalysis, applyAnalysis, cancelAnalysis, startAnalysis,
    copyTitle, copyBody, copyReport, copyCreateUrl, copyAnalysisLink, openIssue,
    openAnalysisSession, copyFallbackSummary, exportFallbackSummary, fallbackSummary, reportText, analysisThreadId,
  };
}
