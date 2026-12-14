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

const RUNNING_STATES = ['preparing', 'starting', 'running', 'blocked'];
const FAILED_STATES = ['failed', 'cancelled', 'interrupted'];
const emptyReport = () => ({ kind: 'bug', title: '', body: '', attachments: [] });

export function createPanel({
  document, window, call, bridge, reportPreview, crypto, setTimeout: schedule = setTimeout, clearTimeout: cancel = clearTimeout,
}) {
  const app = document.getElementById('app');
  const state = {
    stage: 'input', /** 'input' | 'report' | 'analysis' | 'history' */
    view: 'input', /** deterministic default view inside the record: 'input' | 'report' | 'progress' */
    reportMode: 'preview',
    busy: false, error: '', notice: '',
    settings: { project: '', issueCreateUrl: '' },
    feedbackId: undefined, revision: undefined,
    /** Always the user's own original description. Analysis output never lands here. */
    report: emptyReport(),
    /** The AI report plus the local edits the user makes in the report view. */
    generatedReport: undefined,
    reportStale: false,
    /** Last saved original description, used to flag unsaved edits as stale. */
    persistedReport: undefined,
    draft: undefined, items: [], clients: [], clientId: '',
    analysis: undefined, material: '', hash: '', dirty: false, pendingDiagnostic: undefined,
  };
  let poll;
  let footerNode;
  let staleBannerNode;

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
  function hasDraftContent() {
    return !!String(state.report.body || '').trim() || !!(state.report.attachments || []).length ||
      !!stripKind(state.report.title).trim();
  }
  /** Turn the Host's neutral issueReport prefill into an editable description.
   * Only data, bounded and sanitized by the Host; the plugin never submits it itself. */
  function diagnosticReport(payload) {
    const title = String(payload?.title || '').trim();
    const summary = String(payload?.summary || payload?.hint || '').trim();
    const details = String(payload?.detailsMarkdown || '').trim();
    const origin = ['自动诊断', payload?.issueId ? `issue ${payload.issueId}` : '', payload?.threadId ? `会话 ${payload.threadId}` : '']
      .filter(Boolean).join(' · ');
    const body = ['## 自动诊断', title ? `### ${title}` : '', summary, details ? `### 诊断详情\n${details}` : '', `> 来源：${origin}`]
      .filter(Boolean).join('\n\n').slice(0, 100000);
    return { title: `bug: ${(title || '自动诊断发现的问题').slice(0, 184)}`, body };
  }
  function applyDiagnosticPrefill(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (state.stage !== 'input' || hasDraftContent()) {
      state.pendingDiagnostic = payload;
      state.notice = '已保留当前草稿，自动诊断上下文未写入。点「新建草稿」后会带入。';
      render();
      return;
    }
    const report = diagnosticReport(payload);
    state.report = { ...state.report, title: report.title, body: report.body };
    state.pendingDiagnostic = undefined;
    state.dirty = true;
    state.notice = '已从自动诊断带入本次异常上下文，可补充说明后开始分析或提交。';
    render();
  }
  function statusLabel(item) {
    return item.status === 'ready' ? '分析完成' : item.status === 'analyzing' ? '分析中' : '草稿';
  }
  function whenLabel(timestamp) {
    if (!Number.isFinite(timestamp)) return '';
    try { return new Date(timestamp).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; }
  }
  function hasReport() { return state.generatedReport !== undefined; }
  function reportIsStale() {
    if (!state.generatedReport) return false;
    if (state.reportStale) return true;
    if (!state.persistedReport) return false;
    return JSON.stringify(state.report) !== JSON.stringify(state.persistedReport);
  }
  function runningAnalysis() { return RUNNING_STATES.includes(state.analysis?.state); }
  function failedAnalysis() { return FAILED_STATES.includes(state.analysis?.state); }
  function preparedAnalysis() {
    return !runningAnalysis() && !failedAnalysis() && state.analysis?.state !== 'ready' && Boolean(state.hash);
  }
  function reportThreadUrl() {
    const url = state.analysis?.threadUrl;
    return state.feedbackId && analysisThreadId(url) ? url : undefined;
  }
  /** Report derived from a ready analysis for records that predate the stored
   * `generatedReport` field. Server projection wins whenever it is present. */
  function legacyReport(analysis, draft) {
    if (!analysis || analysis.state !== 'ready' || typeof analysis.title !== 'string' || typeof analysis.body !== 'string') {
      return undefined;
    }
    return {
      title: analysis.title, body: analysis.body, basedOnDigest: analysis.journalDigest,
      updatedAt: analysis.completedAt ?? draft?.updatedAt ?? Date.now(),
    };
  }
  /** The single deterministic entry rule for an opened record. */
  function routeFor(analysis) {
    const stateName = analysis?.state;
    if (stateName === 'ready' && hasReport()) return 'report';
    if (stateName === 'prepared') return 'progress';
    if (stateName && RUNNING_STATES.includes(stateName)) return 'progress';
    if (stateName && FAILED_STATES.includes(stateName)) return 'progress';
    return 'input';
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
      state.persistedReport = clone(state.report);
      state.clientId = value.draft.clientId ?? state.clients[0]?.id ?? '';
      state.dirty = false;
    } else {
      state.report = emptyReport();
      state.persistedReport = undefined;
      state.clientId = state.clients[0]?.id ?? '';
    }
    // A session is trusted only when bootstrap binds it to an actual draft.
    state.analysis = value.draft ? value.analysis : undefined;
    state.generatedReport = value.draft
      ? (value.generatedReport ? clone(value.generatedReport) : legacyReport(value.analysis, value.draft))
      : undefined;
    state.reportStale = value.draft ? Boolean(value.reportStale) : false;
    state.material = state.analysis?.material ?? '';
    state.hash = state.analysis?.hash ?? '';
    state.view = routeFor(state.analysis);
    state.stage = state.view === 'report' ? 'report' : state.view === 'progress' ? 'analysis' : 'input';
    state.reportMode = 'preview';
    if (runningAnalysis()) schedulePoll();
  }

  async function save() {
    const value = await call({
      op: 'save', feedbackId: state.feedbackId, revision: state.revision,
      clientId: state.clientId || undefined, report: state.report,
      ...(state.generatedReport ? { generatedReport: state.generatedReport } : {}),
    });
    state.feedbackId = value.draft.id;
    state.revision = value.revision;
    state.draft = value.draft;
    state.report = clone(value.draft.report);
    state.persistedReport = clone(state.report);
    // Older projections omit the second field; keep the locally derived one.
    if (value.generatedReport !== undefined) state.generatedReport = clone(value.generatedReport);
    if (value.reportStale !== undefined) state.reportStale = Boolean(value.reportStale);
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
    const pending = state.pendingDiagnostic;
    Object.assign(state, {
      stage: 'input', view: 'input', reportMode: 'preview', busy: false, error: '', notice: '已新建空白草稿',
      feedbackId: undefined, revision: undefined, draft: undefined,
      report: emptyReport(), persistedReport: undefined,
      generatedReport: undefined, reportStale: false,
      analysis: undefined, material: '', hash: '', dirty: false,
    });
    if (pending) { state.pendingDiagnostic = undefined; applyDiagnosticPrefill(pending); }
    else render();
  }
  async function loadDraft(id) {
    cancel(poll);
    const value = await call({ op: 'bootstrap', feedbackId: id });
    applyBootstrap(value);
    state.error = '';
    state.notice = state.stage === 'analysis' ? '已打开草稿，请检查脱敏材料或分析状态。'
      : state.stage === 'report' ? '已打开记录，默认显示分析报告。'
      : '已打开草稿';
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
      state.report = emptyReport(); state.persistedReport = undefined;
      state.generatedReport = undefined; state.reportStale = false;
      state.analysis = undefined; state.material = ''; state.hash = '';
      state.stage = 'input'; state.view = 'input';
    }
    state.notice = '草稿已删除';
    render();
  }

  async function prepare() {
    const hadReport = hasReport();
    await saveIfNeeded();
    if (!state.clientId) throw new Error('请选择可用的分析成员，或直接手动填写');
    const value = await call({
      op: 'prepare-analysis', feedbackId: state.feedbackId, revision: state.revision, clientId: state.clientId,
    });
    state.analysis = value.analysis;
    state.material = value.material;
    state.hash = value.hash;
    state.stage = 'analysis';
    state.view = 'progress';
    state.notice = hadReport
      ? '重新分析材料已准备。完成后将更新报告，当前旧报告仍保留；请检查脱敏材料后选择成员发送。'
      : '分析材料已准备。请检查脱敏材料后再开始分析。';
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
    state.view = 'progress';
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
      // Keep the original description untouched: the report is its own field.
      state.generatedReport = {
        title: state.analysis.title,
        body: state.analysis.body,
        basedOnDigest: state.analysis.journalDigest,
        updatedAt: state.analysis.completedAt ?? Date.now(),
      };
      state.reportStale = false;
      state.dirty = true;
      state.stage = 'report';
      state.view = 'report';
      state.reportMode = 'preview';
      cancel(poll);
      try { await save(); } catch { /* the report stays visible and unsaved */ }
      state.notice = '分析完成，已切换到最新分析报告。';
    } else if (FAILED_STATES.includes(state.analysis?.state)) {
      state.error = state.analysis.error ?? '分析已停止，草稿仍保留。';
      state.stage = 'analysis';
      state.view = 'progress';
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
        if (state.stage === 'analysis' && RUNNING_STATES.includes(state.analysis?.state)) schedulePoll();
      });
    }, 1500);
  }
  /** Kept for callers that used to adopt the report manually: a ready record now
   * opens its report directly, so this only switches to that deterministic view. */
  async function applyAnalysis() {
    if (!state.generatedReport) return;
    await saveIfNeeded();
    state.stage = 'report';
    state.view = 'report';
    render();
  }
  async function cancelAnalysis() {
    const value = await call({ op: 'cancel-analysis', feedbackId: state.feedbackId });
    state.analysis = value.analysis;
    state.stage = 'analysis';
    state.view = 'progress';
    state.notice = '已停止等待，草稿已保留；分析对话可在宿主中查看。';
    cancel(poll);
    render();
  }
  async function switchView(target) {
    if (target === 'input') {
      if (state.stage === 'report') await saveIfNeeded();
      // Keep the analysis stage while a run is active so the progress tab stays
      // reachable; the run's description view is read-only.
      state.view = 'input';
      state.stage = runningAnalysis() || failedAnalysis() ? 'analysis' : 'input';
    } else if (target === 'report') {
      if (state.generatedReport) { await saveIfNeeded(); state.view = 'report'; state.stage = 'report'; }
    } else {
      state.view = 'progress'; state.stage = 'analysis';
    }
  }
  /** "跳过分析直接预览" builds a report from the original description only. The
   * server records the current digest as its basis, so later edits turn stale. */
  async function skipAnalysisPreview() {
    state.generatedReport = {
      title: state.report.title || `${state.report.kind ?? 'bug'}: 反馈`,
      body: state.report.body,
      updatedAt: Date.now(),
    };
    state.reportStale = false;
    state.dirty = true;
    state.stage = 'report';
    state.view = 'report';
    state.reportMode = 'preview';
    try { await save(); } catch { /* keep the local report; closing retries the save */ }
    state.notice = '已生成可直接预览的报告（未经过成员分析）。';
    render();
    return state.generatedReport;
  }

  async function copyConfirmed(value) {
    let receipt;
    try { receipt = await bridge('clipboard.text', value); }
    catch { receipt = undefined; }
    if (receipt !== true) throw new Error('复制失败：宿主未确认写入剪贴板，请手动选择并复制');
    return true;
  }
  async function copy(value, message) {
    await copyConfirmed(value);
    state.notice = message;
    render();
  }
  /** Inline, layout-stable feedback: only the clicked pill changes for ~1.5s. */
  function flashCopied(node, label) {
    if (!node) return;
    node.textContent = '✓ 已复制';
    node.className = `${node.className.replace(/\s*copied\s*/u, ' ').trim()} copied`;
    schedule(() => {
      node.textContent = label;
      node.className = node.className.replace(/\s*copied\s*/u, ' ').trim();
    }, 1500);
  }
  async function copyInline(read, node, label) {
    try {
      await copyConfirmed(read());
      flashCopied(node, label);
      if (state.error) { state.error = ''; render(); }
    } catch (error) {
      state.error = error?.message || '复制失败';
      render();
    }
  }
  async function copyTitle() { await copy(state.generatedReport?.title ?? '', '已复制标题'); }
  async function copyBody() { await copy(state.generatedReport?.body ?? '', '已复制报告正文'); }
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
            onOriginalEdited();
          },
        }),
        el('span', { text: label }),
      ])),
    ]);
  }
  function titleField(readOnly) {
    return el('label', { className: 'field' }, [
      el('span', { className: 'label', text: '问题标题' }),
      el('input', {
        id: 'feedback-title', type: 'text', value: state.report.title, maxLength: 200,
        disabled: state.busy, readOnly,
        placeholder: '留空时根据正文生成',
        onInput: event => { state.report.title = event.target.value; onOriginalEdited(); },
      }),
      el('span', { className: 'hint', text: '仅作为分析输入素材，不会覆盖已生成的分析报告。' }),
    ]);
  }
  function bodyField(readOnly) {
    return el('label', { className: 'field body-field' }, [
      el('span', { className: 'label', text: '问题描述' }),
      el('textarea', {
        id: 'feedback-body', value: state.report.body, maxLength: 100000, disabled: state.busy, readOnly,
        placeholder: '描述现象、复现步骤或期望功能。请不要填写密码、令牌或隐私信息。',
        onInput: event => { state.report.body = event.target.value; onOriginalEdited(); },
      }),
    ]);
  }
  function analysisSettings() {
    if (hasReport() || runningAnalysis()) return null;
    if (state.clients.length === 0) {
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
      el('span', { className: 'label', text: '分析成员（下一步预览脱敏材料后再发送）' }),
      select,
      el('span', { className: 'hint', text: '这一步只准备材料，不会发送；预览后选择成员才开始分析。' }),
    ]);
  }

  function onOriginalEdited() {
    state.dirty = true;
    if (staleBannerNode) staleBannerNode.hidden = !reportIsStale();
    renderFooter();
  }

  function contextTabs() {
    const running = runningAnalysis();
    const failed = failedAnalysis();
    if (state.stage === 'report' || (state.stage === 'input' && hasReport())) {
      const stale = reportIsStale();
      return el('div', { className: 'context-tabs' }, [
        el('div', { className: 'segmented', role: 'tablist' }, [
          segTab('分析报告', state.view === 'report', () => switchView('report'), 'ready'),
          segTab(stale ? '原始描述（已修改）' : '原始描述', state.view === 'input', () => switchView('input'), stale ? 'stale' : ''),
        ]),
        el('span', { className: 'meta-chip', text: state.generatedReport?.updatedAt ? `报告版本 ${whenLabel(state.generatedReport.updatedAt)}` : '' }),
      ]);
    }
    if (state.stage === 'analysis' && (running || failed)) {
      return el('div', { className: 'context-tabs' }, [
        el('div', { className: 'segmented', role: 'tablist' }, [
          segTab(failed ? '分析状态' : '分析进度', state.view === 'progress', () => switchView('progress'), running ? 'analyzing' : ''),
          segTab('原始描述（只读）', state.view === 'input', () => switchView('input'), ''),
        ]),
        el('span', { className: 'meta-chip', text: failed ? '分析未完成' : '成员分析中' }),
      ]);
    }
    return null;
  }
  function segTab(label, active, action, dot) {
    return el('button', {
      type: 'button', className: `seg-tab${active ? ' active' : ''}`, 'aria-selected': active ? 'true' : 'false',
      role: 'tab', onClick: () => run(action),
    }, [
      ...(dot ? [el('span', { className: `dot ${dot}` })] : []),
      el('span', { text: label }),
    ]);
  }

  function renderReportView(content) {
    const report = state.generatedReport;
    if (!report) return;
    if (reportIsStale()) {
      content.append(el('div', { className: 'flat-banner warn', role: 'status' }, [
        el('span', { text: '原始描述已修改，当前报告基于旧版生成。' }),
      ]));
    }
    const titleInput = el('input', {
      id: 'report-title', type: 'text', className: 'title-editable', value: report.title,
      maxLength: 200, 'aria-label': '报告标题', disabled: state.busy,
      onInput: event => { state.generatedReport.title = event.target.value; state.dirty = true; },
    });
    const copyTitleNode = el('button', {
      type: 'button', className: 'copy-pill', text: '复制标题', title: '复制报告标题',
      onClick: () => copyInline(() => state.generatedReport?.title ?? '', copyTitleNode, '复制标题'),
    });
    content.append(el('div', { className: 'report-title-card' }, [
      el('div', { className: 'card-micro-label' }, [el('span', { text: '报告标题（可直接微调）' })]),
      el('div', { className: 'title-inline-row' }, [titleInput, copyTitleNode]),
    ]));

    const copyBodyNode = el('button', {
      type: 'button', className: 'copy-pill', text: '复制正文', title: '复制报告正文',
      onClick: () => copyInline(() => state.generatedReport?.body ?? '', copyBodyNode, '复制正文'),
    });
    const modeButton = (mode, label) => el('button', {
      type: 'button', className: `mode-btn${state.reportMode === mode ? ' active' : ''}`, text: label,
      onClick: () => { state.reportMode = mode; render(); },
    });
    const bodyCard = el('div', { className: 'report-body-card' }, [
      el('div', { className: 'body-card-toolbar' }, [
        el('div', { className: 'body-toolbar-left' }, [
          el('span', { className: 'card-micro-label', text: '报告正文' }),
          el('div', { className: 'mode-switch' }, [modeButton('preview', '预览'), modeButton('raw', '编辑')]),
        ]),
        el('div', { className: 'body-toolbar-right' }, [copyBodyNode]),
      ]),
    ]);
    if (state.reportMode === 'raw') {
      bodyCard.append(el('textarea', {
        id: 'report-body', className: 'report-body-textarea', value: report.body, maxLength: 100000,
        'aria-label': '报告正文', disabled: state.busy,
        onInput: event => { state.generatedReport.body = event.target.value; state.dirty = true; },
      }));
    } else {
      bodyCard.append(el('div', { className: 'report-body-preview' }, [reportPreview(report.body, el)]));
    }
    content.append(bodyCard);
  }

  function renderInputView(content) {
    const readonly = runningAnalysis();
    if (hasReport()) {
      staleBannerNode = el('div', { className: 'flat-banner warn', role: 'status' }, [
        el('span', { text: '原始描述已修改，当前报告基于旧版生成。' }),
      ]);
      staleBannerNode.hidden = !reportIsStale();
      content.append(staleBannerNode);
    } else {
      staleBannerNode = undefined;
    }
    content.append(typeField(), titleField(readonly), bodyField(readonly));
    const settings = analysisSettings();
    if (settings) content.append(settings);
    const session = sessionRow();
    if (session) content.append(session);
  }

  function renderAnalysisStage(content) {
    const running = runningAnalysis();
    const failed = failedAnalysis();
    const prepared = preparedAnalysis();
    content.append(heading('分析'));
    content.append(el('details', {}, [
      el('summary', { text: '查看将发送的脱敏材料' }),
      el('textarea', { className: 'material', value: state.material, readOnly: true, 'aria-label': '脱敏分析材料' }),
    ]));
    if (running) {
      content.append(el('div', { className: 'notice analysis-progress', role: 'status' }, [
        el('span', { className: 'analysis-progress-text', text: state.analysis?.progress ?? '分析请求已发送，等待成员开始。' }),
        stopControl(),
      ]));
    }
    if (state.analysis?.state === 'ready') {
      content.append(el('div', { className: 'notice' }, [
        note('分析完成，报告已单独保存。'),
        button('查看分析报告', applyAnalysis, 'primary'),
      ]));
    }
    const session = sessionRow(running || failed ? 'secondary' : 'primary');
    if (session) content.append(session);
    // The final explicit member choice after the material preview is the
    // consent to send. Nothing is preselected, so opening or restoring the
    // panel cannot send by itself.
    if (prepared && state.clients.length) {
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
  }

  function renderHistoryContent(content) {
    const list = state.items.length ? el('div', { className: 'history-list' }, state.items.map(item => {
      const article = el('article', {
        className: 'history-item', role: 'button', tabIndex: 0,
        'aria-label': `打开记录 ${item.title}`,
        onClick: event => {
          // A row click opens the deterministic view; the inner actions keep
          // their own click targets.
          if (event && event.target && event.target !== article) return;
          void run(() => loadDraft(item.id));
        },
      }, [
        el('div', { className: 'history-heading' }, [
          el('h2', { text: item.title }),
          el('span', { className: `status status-${item.status}`, text: statusLabel(item) }),
        ]),
        el('div', { className: 'history-actions' }, [
          button('打开', () => loadDraft(item.id), 'secondary'),
          ...(item.status === 'draft' || item.status === 'ready'
            ? [button('删除', () => deleteDraft(item.id, item.revision), 'text')] : []),
        ]),
      ]);
      return article;
    })) : note('还没有草稿。', 'history-empty');
    content.append(list);
  }

  function sessionLink() {
    if (!reportThreadUrl()) return null;
    return el('button', {
      type: 'button', className: 'text session-link', text: '查看分析会话',
      title: '在宿主中查看本轮分析会话',
      onClick: () => run(openAnalysisSession),
    });
  }

  function renderReportFooter() {
    const stale = reportIsStale();
    if (stale) {
      footerNode.append(
        el('div', { className: 'footer-left' }, [el('span', { text: '原始描述已修改（报告基于旧版）' })]),
        el('div', { className: 'footer-right' }, [
          button('查看原报告', async () => { await saveIfNeeded(); state.stage = 'report'; state.view = 'report'; }, 'secondary'),
          button('基于新描述重新分析', prepare, 'primary'),
        ]),
      );
      return;
    }
    const main = button('打开 CodeHub 新建页', openIssue, 'primary');
    main.dataset.publish = 'manual';
    const createUrlNode = el('button', {
      type: 'button', className: 'copy-icon-btn', text: '⧉',
      title: '复制 CodeHub 新建页链接', 'aria-label': '复制新建页链接',
      onClick: () => copyInline(() => state.settings.issueCreateUrl, createUrlNode, '⧉'),
    });
    const session = sessionLink();
    footerNode.append(
      el('div', { className: 'footer-left' }, [
        el('span', { className: 'save-status-inline', text: '已保存 · 仅正文不含截图' }),
        ...(session ? [session] : []),
      ]),
      el('div', { className: 'footer-right' }, [
        button('重新分析', prepare, 'secondary'),
        main,
        createUrlNode,
      ]),
    );
  }

  function renderInputFooter() {
    const running = runningAnalysis();
    if (running) {
      footerNode.append(
        el('div', { className: 'footer-left' }, [el('span', { text: '后台正在分析此描述…' })]),
        el('div', { className: 'footer-right' }, [
          button('查看分析进度', async () => { state.view = 'progress'; state.stage = 'analysis'; }, 'primary'),
        ]),
      );
      return;
    }
    if (hasReport()) {
      if (reportIsStale()) {
        footerNode.append(
          el('div', { className: 'footer-left' }, [el('span', { text: '原始描述已修改（报告基于旧版）' })]),
          el('div', { className: 'footer-right' }, [
            button('查看原报告', async () => { await saveIfNeeded(); state.stage = 'report'; state.view = 'report'; }, 'secondary'),
            button('基于新描述重新分析', prepare, 'primary'),
          ]),
        );
        return;
      }
      footerNode.append(
        el('div', { className: 'footer-left' }, [el('span', { text: '已关联分析报告' })]),
        el('div', { className: 'footer-right' }, [
          button('重新分析', prepare, 'secondary'),
          button('查看分析报告', async () => { await saveIfNeeded(); state.stage = 'report'; state.view = 'report'; }, 'primary'),
        ]),
      );
      return;
    }
    const saveStatus = state.dirty ? '草稿有未保存修改' : state.feedbackId ? '草稿已保存' : '尚未保存';
    footerNode.append(
      el('div', { className: 'footer-left' }, [el('span', { className: 'save-status', text: saveStatus })]),
      el('div', { className: 'footer-right' }, [
        button('保存草稿', save, 'text'),
        button('跳过分析直接预览', skipAnalysisPreview, 'secondary'),
        ...(state.clients.length ? [button('生成分析报告', prepare, 'primary')] : []),
      ]),
    );
  }

  function renderAnalysisFooter() {
    const running = runningAnalysis();
    const failed = failedAnalysis();
    if (running) {
      const busy = button('分析中…', () => {}, 'primary', true);
      busy.setAttribute('aria-busy', 'true');
      footerNode.append(el('div', { className: 'footer-left' }, [el('span', { text: '等待分析完成中…' })]), el('div', { className: 'footer-right' }, [busy]));
      return;
    }
    if (failed) {
      footerNode.append(
        el('div', { className: 'footer-left' }, [el('span', { text: '分析未完成，原始描述完整保留' })]),
        el('div', { className: 'footer-right' }, [
          button('返回原始描述', async () => { state.stage = 'input'; state.view = 'input'; }, 'text'),
          button('重新准备材料', prepare, 'primary'),
        ]),
      );
      return;
    }
    if (state.analysis?.state === 'ready') {
      footerNode.append(el('div', { className: 'footer-left' }, []), el('div', { className: 'footer-right' }, [
        button('查看分析报告', applyAnalysis, 'primary'),
      ]));
      return;
    }
    // prepared: material review + explicit member consent
    footerNode.append(
      el('div', { className: 'footer-left' }, [el('span', { text: '已自动脱敏本地路径与凭据' })]),
      el('div', { className: 'footer-right' }, [
        button('返回编辑', async () => {
          cancel(poll);
          if (hasReport()) { state.stage = 'report'; state.view = 'report'; } else { state.stage = 'input'; state.view = 'input'; }
        }, 'text'),
        button('重新准备材料', prepare, 'text'),
      ]),
    );
  }

  function renderFooter() {
    if (!footerNode) return;
    footerNode.replaceChildren();
    if (state.stage === 'history') renderHistoryFooter();
    else if (state.stage === 'report') renderReportFooter();
    else if (state.stage === 'analysis' && state.view !== 'input') renderAnalysisFooter();
    else renderInputFooter();
  }
  function renderHistoryFooter() {
    footerNode.replaceChildren();
    footerNode.append(
      el('div', { className: 'footer-left' }, [el('span', { text: `共 ${state.items.length} 条记录` })]),
      el('div', { className: 'footer-right' }, [
        button('返回', async () => {
          state.stage = state.view === 'report' ? 'report' : state.view === 'progress' ? 'analysis' : 'input';
        }, 'text'),
        button('新建草稿', startNew, 'primary'),
      ]),
    );
  }

  function render() {
    const content = el('section', { className: 'content' });
    const footer = el('footer');
    footerNode = footer;
    staleBannerNode = undefined;
    app.replaceChildren();
    app.dataset.stage = state.stage;
    app.append(el('header', {}, [
      el('div', {}, [
        el('h1', { text: 'CodeHub 问题反馈' }),
        note('整理问题或分析报告，检查脱敏内容后由你打开 CodeHub 提交。'),
      ]),
      el('div', { className: 'feedback-nav' }, [
        button('新建草稿', startNew, 'text'),
        el('button', { type: 'button', className: 'secondary', text: '草稿记录', disabled: state.busy, onClick: () => run(refreshHistory) }),
      ]),
    ]));
    if (state.error) content.append(el('p', { role: 'alert', className: 'error', text: state.error }));
    if (state.notice) content.append(el('p', { role: 'status', className: 'hint', text: state.notice }));
    if (state.stage === 'history') {
      renderHistoryContent(content);
      renderHistoryFooter();
      app.append(content, footer);
      return;
    }
    const tabs = contextTabs();
    if (tabs) app.append(tabs);
    if (state.stage === 'report') renderReportView(content);
    else if (state.stage === 'analysis' && state.view !== 'input') renderAnalysisStage(content);
    else renderInputView(content);
    renderFooter();
    app.append(content, footer);
  }

  async function boot() {
    try {
      applyBootstrap(await call({ op: 'bootstrap' }));
      state.notice = state.stage === 'report' ? '已打开记录，默认显示分析报告。'
        : state.stage === 'analysis' ? '已打开草稿，请检查脱敏材料或分析状态。' : '';
      render();
      const intent = await bridge('intent', 'issueReport').catch(() => null);
      if (intent) applyDiagnosticPrefill(intent);
    } catch (error) {
      state.error = error?.message || '反馈面板无法打开';
      render();
    }
  }

  return {
    state, boot, render, save, saveIfNeeded, startNew, loadDraft, refreshHistory, deleteDraft,
    prepare, analyze, refreshAnalysis, applyAnalysis, cancelAnalysis, startAnalysis,
    switchView, skipAnalysisPreview, reportIsStale,
    copyTitle, copyBody, copyCreateUrl, copyAnalysisLink, openIssue,
    openAnalysisSession, copyFallbackSummary, exportFallbackSummary, fallbackSummary, reportText, analysisThreadId,
  };
}
