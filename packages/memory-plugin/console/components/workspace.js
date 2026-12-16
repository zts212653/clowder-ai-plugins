// Verified console component. No host page, global keyboard hook or background polling.
(() => {
  'use strict';
  const id = 'official.memory';
  const active = () => plugOn(id) && !!PDL_PLUGIN_FRAGS[id]?.views?.['memory.workspace'];
  const base = '/api/plugins/' + id;
  const routes = new Map([
    ['thread', '对话'],
    ['search', '检索'],
    ['taste', '偏好'],
    ['people', '人物'],
    ['profile', '档案'],
    ['entities', '实体'],
    ['events', '事件'],
    ['matters', '事情'],
    ['recall', '召回'],
    ['catalog', '资料库'],
    ['pending', '待审批'],
  ]);
  const endpoints = {
    F221: 'taste-proposals',
    F231: 'profile-updates',
    F260: 'entity-proposals',
    F276: 'person-memory-proposals',
    F321: 'event-memory-corrections',
  };
  const encode = encodeURIComponent;
  const esc = (v) =>
    String(v ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const title = (x) =>
    x.title ||
    x.detail?.rationale ||
    x.displayName ||
    x.canonicalName ||
    x.headline ||
    x.topic ||
    x.key ||
    x.summary ||
    x.name ||
    x.id;
  const description = (x) =>
    x.value ?? x.takeaway ?? x.scene ?? x.snippet ?? x.description ?? x.content ?? x.summary ?? x.body ?? x.text ?? '';
  const key = (x) => x.id ?? x.key ?? x.entityId ?? x.personId ?? x.eventId ?? x.matterId ?? x.proposalId;
  const revision = (x) => x.personRevision || x.revision;
  const btn = (name, label, attrs = '') =>
    '<button type="button" data-do="' + name + '" ' + attrs + '>' + esc(label) + '</button>';
  const detailText = (x) =>
    [
      'content',
      'description',
      'scene',
      'takeaway',
      'headline',
      'topic',
      'notes',
      'summary',
      'stance',
      'value',
      'text',
      'body',
      'when',
      'asOf',
      'aliases',
      'tags',
      'quotes',
    ]
      .map((k) => {
        const v = x[k];
        return v && (typeof v === 'string' || Array.isArray(v))
          ? '<p>' + esc(Array.isArray(v) ? v.filter((e) => typeof e === 'string').join(' · ') : v) + '</p>'
          : '';
      })
      .join('');
  async function get(path, query, signal) {
    if (!active()) throw new Error('记忆插件已停用');
    const result = await api.get(path, query, { signal, afterCurrentGet: true });
    signal.throwIfAborted();
    if (!active()) throw new Error('记忆插件已停用');
    return result;
  }
  async function post(path, data) {
    if (!active() || chatDataSnapshot.chat.readonly) throw new Error('当前不可写');
    return api.post(path, {}, data);
  }
  const currentThread = () => chatDataSnapshot.chat.threadId;
  const getPending = async (signal) => {
    const page = await get('/api/approval-hub/pending', {}, signal);
    if (!page.identity?.ownerUserId || !Array.isArray(page.items)) throw new Error('审批身份尚未确认');
    return page.items.filter(
      (x) =>
        Object.hasOwn(endpoints, x.sourceFeatureId) &&
        x.ownerUserId === page.identity.ownerUserId &&
        x.resolution === 'open' &&
        x.materialization?.state === 'not_started',
    );
  };
  // F231 explicitly disallows decisions on the summary card. Read the owner's complete change.
  async function profileChange(row, signal) {
    const page = await get(base + '/profile', {}, signal);
    if (page.readStatus !== 'ready' || !Array.isArray(page.entries)) return null;
    const ref = row.navigation?.approvalCardRef;
    const records = [...page.entries];
    if (page.capsuleSetup) records.push({ ...page.capsuleSetup, layer: 'capsule', content: '' });
    const matches = [];
    for (const record of records) {
      if (record.layer !== row.detail?.targetLayer) continue;
      for (const item of record.proposals || []) {
        if (
          item.proposalId !== row.proposalId ||
          item.sourceCatId !== row.requesterCatId ||
          item.status !== 'pending' ||
          item.approvalState !== 'anchored' ||
          !ref?.messageId ||
          !ref.threadId ||
          item.approvalCardRef?.threadId !== ref.threadId ||
          item.approvalCardRef?.messageId !== ref.messageId ||
          item.rationale !== row.detail.rationale ||
          !record.revision ||
          item.expectedRevision !== record.revision ||
          typeof record.content !== 'string' ||
          typeof item.suggestedContent !== 'string'
        )
          continue;
        matches.push({
          revision: record.revision,
          before: record.content,
          after: item.suggestedContent,
          target: record.title || record.layer,
          proposalId: row.proposalId,
        });
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }
  let opening = null;
  class Workspace extends HTMLElement {
    connectedCallback() {
      if (!active() || this.initialized) return;
      this.initialized = true;
      this.thread = this.getAttribute('thread');
      this.tab = this.getAttribute('start') || 'thread';
      this.query = '';
      this.opening =
        opening?.fragment === PDL_PLUGIN_FRAGS[id] && opening.origin === this.thread ? opening.request : null;
      opening = null;
      if (this.opening) {
        this.tab = this.opening.tab;
        this.query = this.opening.q || '';
      }
      this.busy = false;
      this.root = this.shadowRoot || this.attachShadow({ mode: 'open' });
      this.root.innerHTML =
        '<style>' +
        style +
        '</style><main><header><h1>记忆</h1><span>Memory</span></header><nav aria-label="记忆分类"></nav><section aria-live="polite"></section></main>';
      this.body = this.root.querySelector('section');
      this.life = new AbortController();
      this.root.addEventListener(
        'click',
        (e) => {
          const b = e.target.closest('[data-do]');
          if (b && !this.busy && active()) this.click(b.dataset).catch((err) => this.fail(err));
        },
        { signal: this.life.signal },
      );
      this.root.addEventListener(
        'submit',
        (e) => {
          e.preventDefault();
          if (!this.busy && active()) this.submit(e.target).catch((err) => this.fail(err));
        },
        { signal: this.life.signal },
      );
      if (this.opening) this.shortcut(this.opening).catch((e) => this.fail(e));
      else this.list();
    }
    disconnectedCallback() {
      this.initialized = false;
      this.life?.abort();
      this.abort?.abort();
      this.rows = [];
      this.sources = [];
      this.entry = undefined;
      this.profileReview = undefined;
      this.opening = undefined;
      this.query = '';
      this.root?.replaceChildren();
    }
    fail(e) {
      if (e.name === 'AbortError' || !this.isConnected || !active()) return;
      this.body.innerHTML = '<p role="alert">' + esc(e.message || '暂时无法读取') + '</p>' + btn('back', '重新读取');
    }
    async load(renderPage) {
      this.abort?.abort();
      this.abort = new AbortController();
      const signal = this.abort.signal;
      this.body.innerHTML = '<p>正在读取…</p>';
      try {
        const html = await renderPage(signal);
        if (!signal.aborted && active()) this.body.innerHTML = html;
      } catch (e) {
        if (!signal.aborted) this.fail(e);
      }
    }
    async list() {
      this.rows = [];
      this.sources = [];
      const tab = this.tab;
      this.root.querySelector('nav').innerHTML = [...routes]
        .map(([k, v]) => btn('tab', v, 'data-tab="' + k + '" aria-pressed="' + (k === tab) + '"'))
        .join('');
      await this.load(async (signal) => {
        let form = '',
          notice = '',
          rows = [];
        const read = (path, params = {}) => get(base + '/' + path, params, signal);
        if (tab === 'thread') {
          rows = (await read('kv', { threadId: this.thread })).entries;
          form =
            '<form data-mode="save"><label>名称<input required maxlength="100" name="key" placeholder="例如  项目约定"></label><label>内容<textarea required maxlength="10000" name="value" rows="2"></textarea></label><button class="primary">保存到本对话</button></form>';
        } else if (tab === 'search') {
          form =
            '<form data-mode="search" class="line"><input name="q" aria-label="检索内容" value="' +
            esc(this.query) +
            '" placeholder="检索记忆、资料和对话" required maxlength="2000"><button class="primary">检索</button></form>';
          if (!this.query) return form;
          const page = await read('search', { q: this.query, type: 'all', depth: 'summary', limit: 20 });
          if (page.readStatus === 'unavailable') throw new Error('检索暂时不可用');
          if (page.readStatus === 'partial') notice = '部分来源暂时不可用';
          rows = page.groups.flatMap((g) => g.results);
        } else if (tab === 'pending') {
          rows = await getPending(signal);
        } else if (tab === 'recall') {
          const page = await read('recall', { days: '0', threadId: this.thread, limit: 100 });
          rows = page.records.flatMap(({ event }) =>
            (event.results || []).map((r) => ({ ...r, summary: event.query })),
          );
        } else if (tab === 'catalog') {
          const page = await read(tab);
          rows = page.collections || page.items || [];
        } else {
          const page = await read(tab, tab === 'matters' ? { limit: 30 } : { limit: 20, offset: 0 });
          if (page.readStatus === 'unavailable') throw new Error('当前来源不可用');
          rows = page.entries || page.events || page.matters || page.items;
          if (page.meta?.hasMore || page.nextCursor) notice = '显示首批记录，可通过检索查找更多内容';
        }
        if (!Array.isArray(rows)) throw new Error('读取结果不完整');
        this.rows = rows;
        return (
          form +
          '<div class="count">' +
          esc(routes.get(tab)) +
          ' · ' +
          rows.length +
          '<span>' +
          esc(notice) +
          '</span></div>' +
          (rows
            .map(
              (x, i) =>
                '<button type="button" class="row" data-do="detail" data-i="' +
                i +
                '"><b>' +
                esc(title(x) || x.query || '记录') +
                '</b><span>' +
                esc(description(x)) +
                '</span></button>',
            )
            .join('') || '<p>暂无记录</p>')
        );
      });
    }
    async shortcut(request) {
      this.tab = request.tab;
      this.query = request.q || '';
      const loading = this.list();
      const { signal } = this.abort;
      await loading;
      if (signal.aborted || !this.isConnected || !active() || this.thread !== currentThread()) return;
      if (request.card && this.tab === 'pending') {
        const card = request.card;
        const index = this.rows.findIndex(
          (x) =>
            x.sourceFeatureId === card.feature &&
            x.proposalId === card.proposal &&
            x.navigation?.state === 'anchored' &&
            x.navigation.approvalCardRef?.threadId === card.thread &&
            x.navigation.approvalCardRef?.messageId === card.mid,
        );
        if (index === -1) throw new Error('当前账号没有与此消息匹配的待审批提议');
        await this.click({ do: 'detail', i: index });
      }
      if (request.key && this.tab === 'thread') {
        const index = this.rows.findIndex((x) => x.key === request.key);
        if (index < 0) throw new Error('本对话没有该记录');
        await this.click({ do: 'detail', i: index });
      }
    }
    async submit(form) {
      const fields = Object.fromEntries(new FormData(form));
      if (form.dataset.mode === 'search') {
        this.query = fields.q.trim();
        return this.list();
      }
      if (!fields.key.trim() || !fields.value.trim()) throw new Error('请填写名称和内容');
      this.busy = true;
      try {
        const receipt = await post(base + '/kv', { ...fields, threadId: this.thread, updatedBy: 'user' });
        if (receipt.threadId !== this.thread || receipt.key !== fields.key || receipt.value !== fields.value)
          throw new Error('尚未确认写入结果，请重新读取');
        if (this.isConnected) await this.list();
      } finally {
        this.busy = false;
      }
    }
    async jump(source) {
      if (!source?.threadId || (!source.messageId && !source.threadOnly) || source.canOpen === false) return;
      const { threadId, messageId, contentRevision } = source;
      const signal = this.abort.signal;
      const result = await get(
        '/api/evidence/navigation-source',
        { threadId, ...(messageId ? { messageId } : {}), ...(contentRevision ? { contentRevision } : {}) },
        signal,
      );
      const target = result.target;
      if (
        result.status !== 'available' ||
        result.updated !== false ||
        target?.threadId !== threadId ||
        target.messageId !== messageId ||
        (messageId && !target.contentRevision) ||
        (contentRevision && target.contentRevision !== contentRevision)
      )
        throw Error('原始消息已变化或不可访问，请重新读取');
      if (!this.isConnected || this.thread !== currentThread() || signal.aborted) return;
      if (threadId === currentThread()) go('chat');
      return A.msgJump({ thread: threadId, mid: messageId || '' });
    }
    async click(d) {
      if (d.do === 'tab') {
        this.tab = d.tab;
        return this.list();
      }
      if (d.do === 'back') return this.list();
      if (d.do === 'source') return this.jump(this.sources[Number(d.i)]);
      if (d.do === 'decide') return this.decide(d.decision);
      if (d.do === 'inbox') return A.inboxToggle({}, this);
      if (d.do === 'edit') {
        await this.list();
        const form = this.root.querySelector('form');
        if (form) {
          form.elements.key.value = this.entry.key;
          form.elements.key.readOnly = true;
          form.elements.value.value = this.entry.value;
          form.elements.value.focus();
        }
        return;
      }
      if (d.do !== 'detail') return;
      const row = this.rows[Number(d.i)];
      if (row.destination?.kind === 'message') return this.jump(row.destination);
      await this.load(async (signal) => {
        const dest = row.destination || row,
          family = this.tab === 'search' ? dest.kind : this.tab;
        let entry = row,
          links = [],
          actions = '';
        const read = (path, q = {}) => get(base + '/' + path, q, signal);
        if (family === 'thread') {
          entry = await read('kv', { threadId: this.thread, key: row.key });
          if (entry.threadId !== this.thread || entry.key !== row.key) throw new Error('记录已变化');
          actions = btn('edit', '编辑');
        } else if (family === 'pending') {
          const fresh = (await getPending(signal)).find(
            (x) => x.proposalId === row.proposalId && x.sourceFeatureId === row.sourceFeatureId,
          );
          if (!fresh || JSON.stringify(fresh) !== JSON.stringify(row)) throw new Error('提议已变化，请重新读取');
          entry = fresh;
          const change = fresh.sourceFeatureId === 'F231' ? await profileChange(fresh, signal) : null;
          this.profileReview = change;
          if (change)
            actions =
              '<article><h3>' +
              esc(change.target) +
              '</h3><b>当前内容</b><p>' +
              esc(change.before || '空白') +
              '</p><b>提议内容</b><p>' +
              esc(change.after || '空白') +
              '</p></article>';
          if (fresh.navigation?.state === 'anchored') links = [fresh.navigation.approvalCardRef];
          if (
            (fresh.sourceFeatureId === 'F231' ? !!change : fresh.inlineApprovable) &&
            !fresh.detail?.conflict &&
            fresh.sourceFeatureId !== 'F276' &&
            fresh.decisionMode !== 'claim-select'
          )
            actions +=
              btn('decide', '批准', 'data-decision="approve" class="primary"') +
              btn('decide', '拒绝', 'data-decision="reject"');
          else actions = '<p>请在审批中心核对提议和可选项。</p>' + btn('inbox', '查看审批');
        } else if (family === 'document') {
          const doc = await read('search/document', { collection: dest.collection, anchor: dest.anchor });
          entry = doc.document || doc;
        } else if (family === 'matters') {
          const doc = await read('matters/' + encode(key(row)), { expectedRevision: row.revision });
          if (doc.matter?.matterId !== key(row) || doc.matter.revision !== row.revision)
            throw Error('事情已变化，请重新读取');
          entry = doc.matter;
          for (const item of doc.entries.filter((x) => x.status === 'active')) {
            if (item.sourceStatus === 'changed') {
              actions += '<p>原文已更改，请重新核实。</p>';
              continue;
            }
            const source = item.source;
            actions += '<p>' + esc(item.quote || item.summary || '') + '</p>';
            if (source?.threadId && item.sourceStatus === 'current' && source.messageId)
              links.push({ ...source, title: '查看原始消息' });
            if (source?.threadId && item.sourceStatus === 'thread_only')
              links.push({ threadId: source.threadId, threadOnly: true, title: '查看来源对话' });
          }
        } else if (family === 'catalog') {
          actions = '<p>' + esc(row.readStatus === 'ready' ? '已索引文档 ' + row.docCount : '资料库暂不可读') + '</p>';
        } else if (['taste', 'people', 'profile', 'entities', 'events'].includes(family)) {
          const ref = key(dest),
            path = family + '/' + encode(ref),
            rev = revision(dest);
          entry = await read(path, rev ? { revision: rev } : {});
          if (family === 'events' && entry.oversized === true) {
            const { eventId, eventChars, revision: version } = entry;
            if (
              eventId !== ref ||
              !Number.isSafeInteger(eventChars) ||
              eventChars < 1 ||
              eventChars > 6100000 ||
              !version ||
              (rev && rev !== version)
            )
              throw Error('事件内容已变化');
            let raw = '';
            while (raw.length < eventChars) {
              const part = await read(path, { charOffset: raw.length, revision: version });
              if (
                part.revision !== version ||
                part.charOffset !== raw.length ||
                part.totalChars !== eventChars ||
                typeof part.eventSlice !== 'string' ||
                !part.eventSlice ||
                part.eventSlice.length > eventChars - raw.length
              )
                throw Error('事件内容已变化');
              raw += part.eventSlice;
            }
            entry = JSON.parse(raw);
            if (entry.eventId !== ref || entry.revision !== version) throw Error('事件内容已变化');
          }
          if (key(entry) !== ref || !revision(entry) || (rev && revision(entry) !== rev))
            throw new Error('记录版本已变化');
          if (family === 'people') {
            for (const item of [...(entry.claims || []), ...(entry.interactions || [])]) {
              if (item.status === 'redacted' || item.payload?.kind === 'redacted') continue;
              const part = await read(path + '/source', {
                kind: item.claimId ? 'claim' : 'event',
                itemId: item.claimId || item.eventId,
              });
              links.push(...(part.sources || []).filter((x) => x.canOpen === true));
              actions += '<p>' + esc(item.approvedText || item.headline || item.payload?.statement) + '</p>';
            }
          } else {
            const src = await read(path + '/source', { revision: revision(entry) });
            if (src.status === 'ready') links = (src.sources || [src]).filter((x) => x.canOpen === true);
          }
        }
        this.entry = entry;
        this.sources = links.filter((x) => x?.threadId && (x.messageId || x.threadOnly));
        return (
          btn('back', '‹ 返回列表') +
          '<article><h2>' +
          esc(title(entry)) +
          '</h2>' +
          (family === 'pending' ? esc(entry.detail?.targetLayer || '') : detailText(entry)) +
          '</article>' +
          this.sources.map((x, i) => btn('source', x.title || '查看原始消息', 'data-i="' + i + '"')).join('') +
          actions
        );
      });
    }
    async decide(action) {
      const before = this.entry;
      if (this.tab !== 'pending' || !['approve', 'reject'].includes(action)) return;
      this.busy = true;
      const signal = this.abort.signal;
      try {
        const matches = (x) => x.proposalId === before.proposalId && x.sourceFeatureId === before.sourceFeatureId;
        const live = (await getPending(signal)).find(matches);
        if (
          !live ||
          (live.sourceFeatureId === 'F231' ? !this.profileReview : !live.inlineApprovable) ||
          live.detail?.conflict ||
          live.decisionMode === 'claim-select' ||
          live.sourceFeatureId === 'F276' ||
          JSON.stringify(live) !== JSON.stringify(before)
        )
          throw new Error('提议已变化，请重新读取');
        if (
          live.sourceFeatureId === 'F231' &&
          JSON.stringify(await profileChange(live, signal)) !== JSON.stringify(this.profileReview)
        )
          throw new Error('提议已变化，请重新读取');
        const body = {};
        if (live.sourceFeatureId === 'F221' && action === 'approve') {
          if (!live.detail?.decisionDigest) throw new Error('缺少审批摘要');
          body.decisionDigest = live.detail.decisionDigest;
        }
        const receipt = await post(
          '/api/' + endpoints[live.sourceFeatureId] + '/' + encode(live.proposalId) + '/' + action,
          body,
        );
        if (
          receipt?.proposalId !== live.proposalId ||
          receipt.status !== (action === 'approve' ? 'approved' : 'rejected') ||
          (await getPending(signal)).some(matches)
        )
          throw new Error('尚未确认审批结果，请重新读取');
        if (live.sourceFeatureId === 'F231') {
          const confirmation = await get('/api/profile-updates/' + encode(live.proposalId), {}, signal);
          if (confirmation.proposalId !== live.proposalId || confirmation.status !== receipt.status)
            throw new Error('档案审批状态尚未确认');
          if (action === 'approve') {
            const saved = await get(base + '/profile', {}, signal);
            if (
              !saved.entries?.some(
                (e) =>
                  e.content === this.profileReview.after &&
                  e.revision === receipt.revision &&
                  e.proposals?.some((p) => p.proposalId === live.proposalId && p.status === 'approved'),
              )
            )
              throw new Error('档案写入尚未确认，请重新读取');
          }
        }
        await this.list();
      } finally {
        this.busy = false;
      }
    }
  }
  const style = `
    :host { display:block; color:var(--fg); font:14px/1.55 var(--font-text,system-ui); min-width:0 }
    * { box-sizing:border-box } main { width:min(100%,850px); margin:0 auto; padding:clamp(12px,4vw,42px) }
    header,.count { display:flex; align-items:baseline; gap:12px; flex-wrap:wrap; color:var(--fg-muted); margin:0 0 14px }
    h1,h2,b { color:var(--fg-strong,var(--fg)); margin:0; font-weight:600; letter-spacing:.01em } h1{font-size:26px}
    nav { display:flex; flex-wrap:wrap; gap:5px; padding-bottom:12px; overflow:auto; border-bottom:1px solid var(--line) }
    button,input,textarea { appearance:none; font:inherit; color:inherit; padding:8px 12px; border:1px solid var(--line); border-radius:9px; background:var(--bg-field,transparent) }
    button { cursor:pointer; white-space:nowrap } nav button { border:0; background:none } button:hover,button[aria-pressed=true]{background:var(--bg-selected);color:var(--accent-fg,var(--fg))}
    button.primary { background:var(--accent);color:var(--fg-on-accent,white) }
    button:focus-visible,input:focus-visible,textarea:focus-visible { outline:2px solid var(--focus,var(--accent)); outline-offset:1px }
    section { padding-top:20px; overflow-wrap:anywhere } form { margin-bottom:22px; display:grid; gap:12px; justify-items:start }
    label,input,textarea { display:block; width:100%; min-width:0 } label {color:var(--fg-muted);font-size:13px} label>*{color:var(--fg);margin:5px 0 0}
    .line { grid-template-columns:minmax(0,1fr) auto } button.row { text-align:left; display:block; width:100%; border:none; background:none; border-bottom:1px solid var(--line); border-radius:0; padding:13px 4px; white-space:normal }
    .row:hover {background:var(--bg-hover)} .row span { color:var(--fg-muted); display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
    .count,header span {font-size:12px;letter-spacing:.04em} article { margin:24px 0; white-space:pre-wrap } [role=alert]{color:var(--danger)}
    section>button {margin:0 6px 8px 0} `;
  async function revealWorkbench(entry, request) {
    const thread = currentThread();
    // An open tab keeps its element. Only a newly mounted view consumes opening.
    const surface = Array.from(document.querySelectorAll('official-memory-workspace')).find(
      (item) => item.thread === thread && !item.closest('[hidden], [inert]'),
    );
    if (surface) {
      opening = null;
      return surface.shortcut(request);
    }
    const declared = pdlEntry(entry);
    if (declared?.plugin !== id || !pdlWhen(declared.when) || pdlNodeHidden(entry)) {
      throw Error('当前布局未显示此插件入口');
    }
    opening = { request, fragment: PDL_PLUGIN_FRAGS[id], origin: thread };
    A.open({ ref: entry });
  }
  if (!customElements.get('official-memory-workspace')) customElements.define('official-memory-workspace', Workspace);
  PDL_COMPONENTS['plugin:' + id + '/workspace'] = () =>
    active()
      ? '<official-memory-workspace thread="' +
        esc(currentThread()) +
        '" start="' +
        esc(S.plug[id]?.tab || 'thread') +
        '"></official-memory-workspace>'
      : '';
  PDL_COMPONENTS['plugin:' + id + '/command'] = async function ({ name, args, threadId }, entry) {
    if (!active() || currentThread() !== threadId) return false;
    const activation = PDL_PLUGIN_FRAGS[id];
    if (name === '/remember') {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(args);
      if (!match) throw Error('用法 /remember 名称 内容');
      const stored = await post(base + '/kv', { threadId, key: match[1], value: match[2], updatedBy: 'user' });
      if (stored?.threadId !== threadId || stored.key !== match[1] || stored.value !== match[2])
        throw Error('写入结果未确认');
      if (!active() || PDL_PLUGIN_FRAGS[id] !== activation || currentThread() !== threadId) return true;
      name = '/recall';
      args = stored.key;
    }
    if (name === '/approve' || name === '/archive') {
      if (!args) throw Error('请输入记录编号');
      const result = await post(base + '/publish', { actor: 'user', entryId: args, action: name.slice(1) });
      if (result.entryId !== args || !result.currentStatus) throw Error('变更结果未确认');
      if (active() && PDL_PLUGIN_FRAGS[id] === activation && currentThread() === threadId) toast(result.currentStatus);
      return true;
    }
    if (name === '/reflect') {
      if (!args) throw Error('请输入反思的问题');
      const result = await post(base + '/reflect', { query: args });
      if (result.degraded || !result.reflection) throw Error('反思暂不可用');
      if (active() && PDL_PLUGIN_FRAGS[id] === activation && currentThread() === threadId) toast(result.reflection);
      return true;
    }
    const request = name === '/evidence' ? { tab: 'search', q: args } : { tab: 'thread', key: args };
    await revealWorkbench(entry, request);
    return true;
  };
  class Receipt extends HTMLElement {
    connectedCallback() {
      if (!active() || this.bound) return;
      this.bound = true;
      this.addEventListener('click', (e) => {
        if (!e.target.closest('button') || !active() || !this.isConnected) return;
        const { proposal, feature, mid, thread } = this.dataset;
        const request =
          proposal && feature ? { tab: 'pending', card: { proposal, feature, mid, thread } } : { tab: 'pending' };
        revealWorkbench('plugin:official.memory/workbench', request).catch((err) => {
          if (this.isConnected && active()) toast(err.message);
        });
      });
    }
  }
  if (!customElements.get('official-memory-receipt')) customElements.define('official-memory-receipt', Receipt);
  PDL_COMPONENTS['plugin:' + id + '/receipt'] = function (props) {
    if (!active()) return '';
    const record = props.block || {},
      stamp = record.meta?.approval;
    const attrs = {
      thread: props.threadId,
      mid: props.mid,
      feature: stamp?.producerId,
      proposal: stamp?.canonicalProposalId,
    };
    const data = Object.entries(attrs)
      .map(([k, v]) => ' data-' + k + '="' + esc(v) + '"')
      .join('');
    return (
      '<official-memory-receipt' +
      data +
      '><p>' +
      esc(record.title || '记忆') +
      '</p>' +
      (record.bodyMarkdown
        ? '<details><summary>查看原提议</summary><pre style="white-space:pre-wrap">' +
          esc(record.bodyMarkdown) +
          '</pre></details>'
        : '') +
      '<button type="button">核对待审批提议</button></official-memory-receipt>'
    );
  };
})();
