(() => {
  const rootEl = document.getElementById('app');
  const bootMode = document.documentElement.dataset.mode || 'standalone';
  const paired = bootMode === 'paired';
  if (paired && location.protocol === 'https:' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  const csrfToken = document.documentElement.dataset.csrf || '';
  const CHANNEL = 'clowder-plugin-ui/v1';
  const frameNonce = window.name || '';
  const pendingFrameCalls = new Map();
  let frameSeq = 0;

  if (bootMode === 'pdl-frame') {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (event.source !== window.parent || !data || data.channel !== CHANNEL || data.nonce !== frameNonce) return;
      const entry = pendingFrameCalls.get(data.requestId);
      if (!entry) return;
      pendingFrameCalls.delete(data.requestId);
      clearTimeout(entry.timer);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data.result);
    });
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
      const r = (Math.random() * 16) | 0;
      const v = ch === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  async function rpc(op, payload = {}) {
    if (bootMode === 'pdl-frame') {
      const requestId = ++frameSeq;
      const res = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingFrameCalls.delete(requestId);
          reject(new Error('远程面板请求超时，请重试'));
        }, 30000);
        pendingFrameCalls.set(requestId, { resolve, reject, timer });
        window.parent.postMessage(
          {
            channel: CHANNEL,
            nonce: frameNonce,
            requestId,
            type: 'http',
            request: { method: 'POST', path: 'panel/rpc', body: { op, payload } },
          },
          '*',
        );
      });
      const body = res && res.body ? res.body : {};
      if (!res || res.status < 200 || res.status >= 300 || body.error) {
        throw new Error(body.error || '操作未完成');
      }
      return body.result;
    }

    const response = await fetch('/remote/api/rpc', {
      ...(paired && typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(30000) } : {}),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-uu-remote-csrf': csrfToken,
      },
      body: JSON.stringify({ op, payload }),
    });
    if (paired && response.status === 401) {
      leaveWorkspace();
      throw new Error('请重新配对');
    }
    const body = await response.json().catch(() => ({}));
    if (paired && body.code === 'stale_page' && op === 'dashboard' && !state.draft && !state.sheet) {
      // A plugin restart rotates CSRF. Reload an idle page, never replay writes.
      location.reload();
      throw new Error('正在恢复连接');
    }
    if (!response.ok || body.error) {
      throw new Error(body.error || `请求失败 (${response.status})`);
    }
    return body.result;
  }

  const state = {
    loading: true,
    connected: false,
    data: null,
    selectedThreadId: null,
    expandedMessages: new Set(),
    confirmStopId: null,
    confirmApproveId: null,
    rejectingId: null,
    rejectNote: '',
    runtimePicks: {},
    sheet: null, // 'composer' | 'threads' | 'guide' | 'quick-send'
    draft: '',
    quickPhrase: '',
    routing: { loading: false, targetNames: [], reasonLabel: '服务端自动路由预览' },
    busy: false,
    toast: null,
    rot: 'off', // 'off' | 'cw' | 'ccw'
    rotScale: 1,
  };

  function syncStandaloneRotation() {
    const root = document.documentElement;
    if (bootMode !== 'standalone' || state.rot === 'off') {
      root.removeAttribute('data-remote-rot');
      root.style.removeProperty('--remote-vw');
      root.style.removeProperty('--remote-vh');
      root.style.removeProperty('--remote-transform');
      state.rotScale = 1;
      return;
    }
    const W = Math.max(320, window.innerWidth || 1280);
    const H = Math.max(320, window.innerHeight || 720);
    const targetW = 412;
    const scale = H / targetW;
    const logicalH = W / scale;
    const transform =
      state.rot === 'cw'
        ? `translateX(${W}px) rotate(90deg) scale(${scale.toFixed(5)})`
        : `translateY(${H}px) rotate(-90deg) scale(${scale.toFixed(5)})`;
    state.rotScale = scale;
    root.setAttribute('data-remote-rot', state.rot);
    root.style.setProperty('--remote-vw', `${targetW}px`);
    root.style.setProperty('--remote-vh', `${logicalH.toFixed(2)}px`);
    root.style.setProperty('--remote-transform', transform);
  }

  function createAvatarBadge(catId, avatarDataUrl, altText, fallbackEmoji = '🐾') {
    const src =
      avatarDataUrl || (bootMode === 'standalone' && catId ? `/remote/api/avatar/${encodeURIComponent(catId)}` : '');
    if (!src) return document.createTextNode(fallbackEmoji);
    const img = document.createElement('img');
    img.src = src;
    img.alt = altText || '';
    img.addEventListener('error', () => {
      img.replaceWith(document.createTextNode(fallbackEmoji));
    });
    return img;
  }

  let toastTimer = null;
  let routingTimer = null;
  let pollTimer = null;

  function showToast(text, kind = 'info') {
    state.toast = { text, kind };
    clearTimeout(toastTimer);
    render();
    toastTimer = setTimeout(() => {
      state.toast = null;
      render();
    }, 3200);
  }

  function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'className') node.className = val;
      else if (key === 'text') node.textContent = String(val);
      else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key in node && key !== 'list') {
        node[key] = val;
      } else {
        node.setAttribute(key, String(val));
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  let avatarTable = [];
  function restoreAvatars(data) {
    if (data.avatars) avatarTable = data.avatars;
    for (const row of [...(data.cats || []), ...(data.activeThread?.messages || [])]) {
      if (Number.isInteger(row.avatarIndex)) row.avatarDataUrl = avatarTable[row.avatarIndex];
    }
  }
  let dashboardSequence = 0;
  let dashboardPending = false;
  async function refreshDashboard(silent = false) {
    if (silent && dashboardPending) return;
    const sequence = ++dashboardSequence;
    dashboardPending = true;
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const data = await rpc('dashboard', {
        threadId: state.selectedThreadId,
        ...(paired && state.data
          ? { avatarRevision: state.data.avatarRevision, snapshot: silent ? state.data.snapshot : undefined }
          : {}),
      });
      if (sequence !== dashboardSequence) return;
      if (paired && data.unchanged) {
        if (!state.connected || state.loading) {
          state.connected = true;
          state.loading = false;
          render();
        }
        return;
      }
      if (paired) restoreAvatars(data);
      state.connected = true;
      state.data = data;
      state.selectedThreadId = data.activeThread ? data.activeThread.id : state.selectedThreadId;
      state.loading = false;
      render();
    } catch (err) {
      if (sequence !== dashboardSequence) return;
      state.connected = false;
      state.loading = false;
      if (!silent) showToast(err.message || '读取本机 Clowder 状态失败', 'error');
      render();
    } finally {
      if (sequence === dashboardSequence) dashboardPending = false;
    }
  }

  let leaving = false;
  function leaveWorkspace() {
    leaving = true;
    clearInterval(pollTimer);
    clearTimeout(routingTimer);
    dashboardSequence++;
    avatarTable = [];
    state.data = null;
    state.draft = '';
    rootEl.replaceChildren();
    location.replace('/pair');
  }

  // While a sheet is open, avoid replacing the form but still enforce remote revocation.
  let checking = false;
  async function checkSession() {
    if (checking || leaving) return;
    checking = true;
    try {
      const response = await fetch('/remote/session', {
        method: 'HEAD',
        cache: 'no-store',
        ...(typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(10000) } : {}),
      });
      if (response.status === 401) leaveWorkspace();
    } catch {
      /* The network may be offline. Retry on the next tick. */
    } finally {
      checking = false;
    }
  }

  async function forgetPhone() {
    if (!window.confirm('解除这台设备的配对？再次访问时需要从电脑获取新配对码。')) return;
    try {
      const res = await fetch('/api/unpair', { method: 'POST', headers: { 'x-clowder-unpair': 'self' } });
      if (!res.ok && res.status !== 401) throw new Error();
      leaveWorkspace();
    } catch {
      showToast('未能解除配对，请在电脑端撤销此设备', 'error');
    }
  }

  function scheduleRoutingPreview(content) {
    clearTimeout(routingTimer);
    const threadId = state.selectedThreadId;
    if (!threadId) return;
    state.routing = { ...state.routing, loading: true };
    routingTimer = setTimeout(async () => {
      try {
        const res = await rpc('routing-preview', { threadId, content });
        state.routing = {
          loading: false,
          targetNames: res.targetNames || [],
          reasonLabel: res.reasonLabel || '服务端路由预览',
        };
        renderRoutingPillOnly();
      } catch {
        state.routing = { loading: false, targetNames: [], reasonLabel: '按会话默认规则路由' };
        renderRoutingPillOnly();
      }
    }, 180);
  }

  function renderRoutingPillOnly() {
    const pill = document.getElementById('live-routing-pill');
    if (pill) pill.textContent = routingSummaryText();
    for (const btn of document.querySelectorAll('.cat-pill[data-cat-name]')) {
      const catName = btn.getAttribute('data-cat-name');
      btn.classList.toggle('active', Boolean(catName && state.draft.includes(`@${catName}`)));
    }
  }

  function routingSummaryText() {
    if (state.routing.loading) return '正在向服务端查询发给谁…';
    const names = state.routing.targetNames;
    const who = names && names.length ? names.map((n) => `@${n}`).join(' + ') : '当前对话负责猫猫';
    return `发给：${who}（${state.routing.reasonLabel}）`;
  }

  function createHoldButton(label, holdMs, onComplete) {
    if (!holdMs || holdMs <= 0) {
      return h('button', {
        type: 'button',
        className: 'btn-touch primary',
        text: label,
        onClick: onComplete,
      });
    }
    const fill = h('span', { className: 'hold-fill' });
    const textSpan = h('span', { className: 'btn-label', text: `按住 ${(holdMs / 1000).toFixed(1)}s ${label}` });
    const btn = h('button', { type: 'button', className: 'btn-touch primary' }, [fill, textSpan]);

    let startX = 0;
    let startY = 0;
    let timer = null;
    let raf = null;
    let startedAt = 0;

    const cancelHold = () => {
      if (timer) clearTimeout(timer);
      if (raf) cancelAnimationFrame(raf);
      timer = null;
      raf = null;
      fill.style.width = '0%';
    };

    const tick = () => {
      const ratio = Math.min(1, (performance.now() - startedAt) / holdMs);
      fill.style.width = `${Math.round(ratio * 100)}%`;
      if (ratio < 1 && timer) raf = requestAnimationFrame(tick);
    };

    btn.addEventListener('pointerdown', (e) => {
      if (state.busy) return;
      startX = e.clientX;
      startY = e.clientY;
      startedAt = performance.now();
      cancelHold();
      timer = setTimeout(() => {
        cancelHold();
        onComplete();
      }, holdMs);
      raf = requestAnimationFrame(tick);
    });
    btn.addEventListener('pointermove', (e) => {
      if (!timer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 14) cancelHold();
    });
    btn.addEventListener('pointerup', cancelHold);
    btn.addEventListener('pointercancel', cancelHold);
    btn.addEventListener('pointerleave', cancelHold);
    return btn;
  }

  async function runMutation(work, successText) {
    if (state.busy) return;
    state.busy = true;
    render();
    try {
      await work();
      state.busy = false;
      if (successText) showToast(successText, 'info');
      await refreshDashboard(true);
    } catch (err) {
      state.busy = false;
      showToast(err.message || '操作失败', 'error');
      render();
    }
  }

  function renderDecisionCard(item, holdMs) {
    const isMention = item.family === 'mention';
    const badge = h('span', {
      className: `badge-tag${isMention ? ' ochre' : ''}`,
      text: `${item.badge} · ${item.catName}`,
    });
    const jumpBtn =
      item.threadId && item.threadId !== state.selectedThreadId
        ? h('button', {
            type: 'button',
            className: 'btn-compact',
            text: '切到此对话',
            onClick: () => {
              state.selectedThreadId = item.threadId;
              void refreshDashboard(false);
            },
          })
        : null;

    const children = [
      h('div', { className: 'decision-head' }, [badge, jumpBtn]),
      h('div', { className: 'decision-summary', text: item.summary }),
      item.codePreview ? h('div', { className: 'code-box', text: item.codePreview }) : null,
    ];

    if (isMention) {
      children.push(
        h('div', { className: 'decision-actions' }, [
          h('button', {
            type: 'button',
            className: 'btn-touch',
            text: '标为已处理',
            onClick: () =>
              runMutation(
                () =>
                  rpc('resolve-mention', {
                    threadId: item.threadId,
                    expectedMessageId: item.messageId,
                    expectedRevision: item.expectedRevision,
                  }),
                '已标记 @提及 为已处理',
              ),
          }),
          h('button', {
            type: 'button',
            className: 'btn-touch primary',
            text: '定位并回复',
            onClick: async () => {
              state.selectedThreadId = item.threadId;
              await refreshDashboard(true);
              openComposer(`@${item.catName} `);
            },
          }),
        ]),
      );
      return h('article', { className: 'decision-card mention' }, children);
    }

    if (item.family === 'runtime' && item.runtimeKind === 'question') {
      const pickMap = state.runtimePicks[item.interactionId] || {};
      for (const q of item.questions || []) {
        const current = pickMap[q.id] || [];
        children.push(
          h('div', { className: 'section-label', text: q.question || q.header }),
          h(
            'div',
            { className: 'option-list' },
            (q.options || []).map((opt) =>
              h(
                'button',
                {
                  type: 'button',
                  className: `option-btn${current.includes(opt.label) ? ' selected' : ''}`,
                  onClick: () => {
                    const next = q.multiSelect
                      ? current.includes(opt.label)
                        ? current.filter((v) => v !== opt.label)
                        : [...current, opt.label]
                      : [opt.label];
                    state.runtimePicks[item.interactionId] = { ...pickMap, [q.id]: next };
                    render();
                  },
                },
                [
                  h('div', { text: opt.label }),
                  opt.description ? h('div', { className: 'msg-time', text: opt.description }) : null,
                ],
              ),
            ),
          ),
        );
      }
      children.push(
        createHoldButton('提交回答', holdMs, () =>
          runMutation(
            () =>
              rpc('respond-runtime', {
                interactionId: item.interactionId,
                answers: state.runtimePicks[item.interactionId] || {},
              }),
            '回答已提交',
          ),
        ),
      );
      return h('article', { className: 'decision-card' }, children);
    }

    if (item.family === 'runtime' && item.runtimeKind === 'conversation_decision') {
      const selected = state.runtimePicks[item.interactionId]?.selected || [];
      children.push(
        h(
          'div',
          { className: 'option-list' },
          (item.options || []).map((opt) =>
            h('button', {
              type: 'button',
              className: `option-btn${selected.includes(opt.id) ? ' selected' : ''}`,
              text: opt.label,
              onClick: () => {
                state.runtimePicks[item.interactionId] = { selected: [opt.id] };
                render();
              },
            }),
          ),
        ),
        createHoldButton('确认选择', holdMs, () =>
          runMutation(
            () =>
              rpc('respond-runtime', {
                interactionId: item.interactionId,
                selectedIds: state.runtimePicks[item.interactionId]?.selected || [],
              }),
            '选择已提交',
          ),
        ),
      );
      return h('article', { className: 'decision-card' }, children);
    }

    if (item.family === 'runtime') {
      const acceptDec = (item.decisions || []).find((d) => d.outcome === 'accept') || item.decisions?.[0];
      const declineDec = (item.decisions || []).find((d) => d.outcome !== 'accept') || item.decisions?.[1];
      children.push(
        h('div', { className: 'decision-actions' }, [
          declineDec
            ? h('button', {
                type: 'button',
                className: 'btn-touch',
                text: declineDec.label || '拒绝',
                onClick: () =>
                  runMutation(
                    () => rpc('respond-runtime', { interactionId: item.interactionId, decisionId: declineDec.id }),
                    '已拒绝该运行请求',
                  ),
              })
            : h('span'),
          acceptDec
            ? createHoldButton(acceptDec.label || '批准', holdMs, () =>
                runMutation(
                  () => rpc('respond-runtime', { interactionId: item.interactionId, decisionId: acceptDec.id }),
                  '已批准继续执行',
                ),
              )
            : null,
        ]),
      );
      return h('article', { className: 'decision-card' }, children);
    }

    // Standard Hub Approval (F128/F139/F193/F221/F225/F231/F260/F266/F276/F321)
    if (state.rejectingId === item.id) {
      children.push(
        item.supportsFeedback
          ? h('input', {
              type: 'text',
              className: 'composer-trigger',
              placeholder: '可选：补充驳回原因…',
              value: state.rejectNote,
              onInput: (e) => {
                state.rejectNote = e.target.value;
              },
            })
          : null,
        h('div', { className: 'decision-actions' }, [
          h('button', {
            type: 'button',
            className: 'btn-touch',
            text: '取消',
            onClick: () => {
              state.rejectingId = null;
              state.rejectNote = '';
              render();
            },
          }),
          h('button', {
            type: 'button',
            className: 'btn-touch danger',
            text: '确认驳回',
            onClick: () =>
              runMutation(async () => {
                await rpc('decide-approval', {
                  proposalId: item.proposalId,
                  sourceFeatureId: item.sourceFeatureId,
                  action: 'reject',
                  feedbackNote: state.rejectNote,
                });
                state.rejectingId = null;
                state.rejectNote = '';
              }, '已驳回该审批项'),
          }),
        ]),
      );
      return h('article', { className: 'decision-card' }, children);
    }

    const approveTrigger =
      holdMs > 0
        ? createHoldButton('批准', holdMs, () =>
            runMutation(
              () =>
                rpc('decide-approval', {
                  proposalId: item.proposalId,
                  sourceFeatureId: item.sourceFeatureId,
                  action: 'approve',
                  decisionDigest: item.decisionDigest,
                }),
              '已批准执行',
            ),
          )
        : state.confirmApproveId === item.id
          ? h('button', {
              type: 'button',
              className: 'btn-touch primary',
              text: '再次轻触确认批准',
              onClick: () =>
                runMutation(async () => {
                  state.confirmApproveId = null;
                  await rpc('decide-approval', {
                    proposalId: item.proposalId,
                    sourceFeatureId: item.sourceFeatureId,
                    action: 'approve',
                    decisionDigest: item.decisionDigest,
                  });
                }, '已批准执行'),
            })
          : h('button', {
              type: 'button',
              className: 'btn-touch primary',
              text: '批准',
              onClick: () => {
                state.confirmApproveId = item.id;
                render();
              },
            });

    children.push(
      h('div', { className: 'decision-actions' }, [
        h('button', {
          type: 'button',
          className: 'btn-touch',
          text: '驳回 / 补充意见',
          onClick: () => {
            state.rejectingId = item.id;
            state.rejectNote = '';
            render();
          },
        }),
        approveTrigger,
      ]),
    );
    return h('article', { className: 'decision-card' }, children);
  }

  function openComposer(prefill = '') {
    state.sheet = 'composer';
    if (prefill) state.draft = prefill;
    render();
    scheduleRoutingPreview(state.draft);
    requestAnimationFrame(() => {
      const box = document.getElementById('top-composer-input');
      if (box) {
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
      }
      if (!paired && state.rot === 'off' && window.innerHeight > window.innerWidth * 1.2) {
        void rpc('touch-keyboard', { action: 'show' }).catch(() => {});
      }
    });
  }

  function toggleCatMention(catName) {
    const token = `@${catName} `;
    if (state.draft.includes(`@${catName}`)) {
      state.draft = state.draft.replace(`@${catName} `, '').replace(`@${catName}`, '');
    } else {
      state.draft = `${token}${state.draft}`;
    }
    const box = document.getElementById('top-composer-input');
    if (box) {
      box.value = state.draft;
      box.focus();
    }
    scheduleRoutingPreview(state.draft);
    render();
  }

  function renderTopSheet() {
    if (!state.sheet || !state.data) return null;
    const closeSheet = () => {
      const wasComposer = state.sheet === 'composer';
      state.sheet = null;
      if (wasComposer && !paired && state.rot === 'off' && window.innerHeight > window.innerWidth * 1.2) {
        void rpc('touch-keyboard', { action: 'hide' }).catch(() => {});
      }
      render();
    };

    if (state.sheet === 'threads') {
      return h('div', {}, [
        h('div', { className: 'scrim', onClick: closeSheet }),
        h('section', { className: 'top-sheet' }, [
          h('div', { className: 'topbar-row' }, [
            h('strong', { text: '切换对话线程' }),
            h('button', { type: 'button', className: 'btn-compact', text: '关闭', onClick: closeSheet }),
          ]),
          h(
            'div',
            { className: 'option-list' },
            (state.data.threads || []).map((t) =>
              h(
                'button',
                {
                  type: 'button',
                  className: `option-btn${t.id === state.selectedThreadId ? ' selected' : ''}`,
                  onClick: () => {
                    state.selectedThreadId = t.id;
                    state.sheet = null;
                    void refreshDashboard(false);
                  },
                },
                [
                  h('div', {
                    text: `${t.hasDecision ? '🟠 ' : t.isRunning ? '🔵 ' : ''}${t.title}`,
                  }),
                ],
              ),
            ),
          ),
        ]),
      ]);
    }

    if (state.sheet === 'guide') {
      const url = state.data.server?.url || 'http://127.0.0.1:48125/remote';
      return h('div', {}, [
        h('div', { className: 'scrim', onClick: closeSheet }),
        h('section', { className: 'top-sheet' }, [
          h('div', { className: 'topbar-row' }, [
            h('strong', { text: '网易 UU 远程 · 手机竖屏连接指南' }),
            h('button', { type: 'button', className: 'btn-compact', text: '关闭', onClick: closeSheet }),
          ]),
          h('div', { className: 'code-box', text: `本机回环地址：${url}` }),
          h('div', {
            className: 'msg-body',
            text:
              '1. 手机打开「网易 UU 远程」连入本机，点「旋转屏幕」进入竖屏。\n' +
              '2. 电脑端插件会自动旋转；也可以在左侧点「旋转 UU 竖屏」手动切换。\n' +
              '3. 竖屏界面可直接触控聊天、弹出拼音键盘并一键发送；外出建议开启「隐私屏」。',
          }),
        ]),
      ]);
    }

    if (state.sheet === 'quick-send') {
      return h('div', {}, [
        h('div', { className: 'scrim', onClick: closeSheet }),
        h('section', { className: 'top-sheet' }, [
          h('div', { className: 'topbar-row' }, [
            h('strong', { text: '免打字快捷推进' }),
            h('button', { type: 'button', className: 'btn-compact', text: '取消', onClick: closeSheet }),
          ]),
          h('div', { id: 'live-routing-pill', className: 'routing-pill', text: routingSummaryText() }),
          h('div', { className: 'code-box', text: state.quickPhrase }),
          h('div', { className: 'decision-actions' }, [
            h('button', {
              type: 'button',
              className: 'btn-touch',
              text: '编辑后再发',
              onClick: () => openComposer(state.quickPhrase),
            }),
            h('button', {
              type: 'button',
              className: 'btn-touch primary',
              text: '一键发送',
              onClick: () =>
                runMutation(async () => {
                  const text = state.quickPhrase;
                  state.sheet = null;
                  await rpc('send', {
                    threadId: state.selectedThreadId,
                    content: text,
                    clientId: uuid(),
                  });
                }, '快捷指令已发出'),
            }),
          ]),
        ]),
      ]);
    }

    // Top-Anchored Composer Sheet (upper 56% of screen — zero soft-keyboard occlusion!)
    const threadTitle = state.data.activeThread?.title || '当前对话';
    return h('div', {}, [
      h('div', { className: 'scrim', onClick: closeSheet }),
      h('section', { className: 'top-sheet' }, [
        h('div', { className: 'topbar-row' }, [
          h('strong', { text: `回复：${threadTitle}` }),
          h('div', { className: 'topbar-actions' }, [
            paired
              ? null
              : h('button', {
                  type: 'button',
                  className: 'btn-compact',
                  text: '⌨️ Win键盘',
                  onClick: () => {
                    const box = document.getElementById('top-composer-input');
                    if (box) box.focus();
                    void rpc('touch-keyboard', { action: 'toggle' }).catch(() => {});
                  },
                }),
            h('button', { type: 'button', className: 'btn-compact', text: '收起', onClick: closeSheet }),
          ]),
        ]),
        h('div', { id: 'live-routing-pill', className: 'routing-pill', text: routingSummaryText() }),
        h(
          'div',
          { className: 'cat-pills' },
          (state.data.cats || []).map((cat) =>
            h(
              'button',
              {
                type: 'button',
                'data-cat-name': cat.name,
                className: `cat-pill${state.draft.includes(`@${cat.name}`) ? ' active' : ''}`,
                onClick: () => toggleCatMention(cat.name),
              },
              [
                h('span', { className: 'cat-pill-avatar' }, [
                  cat.hasAvatar || cat.avatarDataUrl
                    ? createAvatarBadge(cat.catId, cat.avatarDataUrl, cat.name, '🐾')
                    : '🐾',
                ]),
                h('span', { text: cat.name }),
              ],
            ),
          ),
        ),
        h('textarea', {
          id: 'top-composer-input',
          className: 'composer-textarea',
          placeholder: '在此输入推进指令（面板置顶于屏幕上半区，不被手机软键盘遮挡）…',
          value: state.draft,
          onInput: (e) => {
            state.draft = e.target.value;
            scheduleRoutingPreview(state.draft);
          },
        }),
        h('button', {
          type: 'button',
          className: 'btn-touch primary',
          disabled: state.busy,
          text: state.busy ? '正在发送…' : '发送指令',
          onClick: () =>
            runMutation(async () => {
              const content = state.draft.trim();
              if (!content) throw new Error('请输入要发送的指令');
              await rpc('send', {
                threadId: state.selectedThreadId,
                content,
                clientId: uuid(),
              });
              state.draft = '';
              state.sheet = null;
              if (!paired && state.rot === 'off' && window.innerHeight > window.innerWidth * 1.2) {
                void rpc('touch-keyboard', { action: 'hide' }).catch(() => {});
              }
            }, '指令已发送'),
        }),
      ]),
    ]);
  }

  function renderMessageCard(msg) {
    const isExpanded = state.expandedMessages.has(msg.id);
    const bodyText = msg.collapsed && !isExpanded ? msg.preview : msg.full || msg.preview;
    const avatarChildren = [];
    if (msg.role !== 'user' && (msg.avatarDataUrl || (bootMode === 'standalone' && msg.hasAvatar && msg.catId))) {
      avatarChildren.push(createAvatarBadge(msg.catId, msg.avatarDataUrl, msg.senderName, '🐾'));
    } else {
      avatarChildren.push(msg.role === 'user' ? '🧑' : '🐾');
    }

    return h('article', { className: `msg-card${msg.role === 'user' ? ' user' : ''}` }, [
      h('div', { className: 'msg-head' }, [
        h('span', { className: 'cat-badge' }, [
          h('span', { className: `cat-ring ${msg.family || 'ragdoll'}` }, avatarChildren),
          h('span', { text: msg.senderName }),
        ]),
        h('span', { className: 'msg-time', text: formatTime(msg.timestamp) }),
      ]),
      h('div', { className: 'msg-body', text: bodyText || '（卡片消息）' }),
      msg.collapsed
        ? h('button', {
            type: 'button',
            className: 'expand-btn',
            text: isExpanded ? '收起长内容' : `展开完整内容（共 ${msg.lineCount} 行）`,
            onClick: () => {
              if (isExpanded) state.expandedMessages.delete(msg.id);
              else state.expandedMessages.add(msg.id);
              render();
            },
          })
        : null,
    ]);
  }

  function render() {
    if (!rootEl || leaving) return;
    const d = state.data;
    const holdMs = d?.config?.holdToApproveMs ?? 600;
    const decisionCount = d?.counts?.decisions ?? 0;
    const runningCount = d?.counts?.running ?? 0;

    const topbar = h('header', { className: 'topbar' }, [
      h('div', { className: 'topbar-row' }, [
        h('div', {}, [
          h('div', { className: 'brand-title', text: 'Clowder · 远程巡检' }),
          h('div', { className: 'brand-sub' }, [
            h('span', { className: paired && !state.connected ? 'dot-ok dot-offline' : 'dot-ok' }),
            h('span', {
              text: paired
                ? state.connected
                  ? '已配对 · 手机工作台'
                  : state.loading
                    ? '正在连接…'
                    : '连接中断 · 正在重试'
                : d?.server?.port
                  ? `本机串流 · 127.0.0.1:${d.server.port}/remote`
                  : '本机回环已就绪',
            }),
          ]),
        ]),
        h('div', { className: 'topbar-actions' }, [
          bootMode === 'standalone'
            ? h('button', {
                type: 'button',
                className: `btn-compact${state.rot === 'cw' ? ' active-rot' : ''}`,
                text: state.rot === 'cw' ? '还原0°' : '↻90°',
                title: '在电脑屏幕上右旋 90° 显示，配合手机 UU 远程旋转屏幕满屏竖屏查看',
                onClick: () => {
                  state.rot = state.rot === 'cw' ? 'off' : 'cw';
                  syncStandaloneRotation();
                  render();
                },
              })
            : null,
          bootMode === 'standalone'
            ? h('button', {
                type: 'button',
                className: `btn-compact${state.rot === 'ccw' ? ' active-rot' : ''}`,
                text: state.rot === 'ccw' ? '还原0°' : '↺90°',
                title: '在电脑屏幕上左旋 90° 显示',
                onClick: () => {
                  state.rot = state.rot === 'ccw' ? 'off' : 'ccw';
                  syncStandaloneRotation();
                  render();
                },
              })
            : null,
          h('button', {
            type: 'button',
            className: 'btn-compact',
            text: '刷新',
            onClick: () => refreshDashboard(false),
          }),
          paired
            ? h('button', { type: 'button', className: 'btn-compact', text: '解除配对', onClick: forgetPhone })
            : h('button', {
                type: 'button',
                className: 'btn-compact',
                text: 'UU指南',
                onClick: () => {
                  state.sheet = 'guide';
                  render();
                },
              }),
        ]),
      ]),
      h('div', { className: 'pulse-bar' }, [
        h('button', {
          type: 'button',
          className: `pulse-pill${decisionCount > 0 ? ' warn' : ''}`,
          text: `● ${decisionCount} 等你决定`,
          onClick: () => {
            const el = document.getElementById('decisions-anchor');
            if (el) el.scrollIntoView({ block: 'start' });
          },
        }),
        h('button', {
          type: 'button',
          className: `pulse-pill${runningCount > 0 ? ' info' : ''}`,
          text: `● ${runningCount} 在进行`,
          onClick: () => {
            state.sheet = 'threads';
            render();
          },
        }),
      ]),
    ]);

    const pdlBanner =
      bootMode === 'pdl-frame'
        ? h('div', { className: 'pdl-host-banner' }, [
            h('span', { text: '推荐：直接将当前电脑原生猫猫会话旋转 90° 满屏竖屏' }),
            h('div', { className: 'topbar-actions' }, [
              h('button', {
                type: 'button',
                className: 'btn-compact active-rot',
                text: '↻ 90° 原生竖屏',
                onClick: () => {
                  window.parent.postMessage({ type: 'clowder:uu-remote:set-rot', rot: 'cw' }, '*');
                },
              }),
              h('button', {
                type: 'button',
                className: 'btn-compact',
                text: '↺ 90°',
                onClick: () => {
                  window.parent.postMessage({ type: 'clowder:uu-remote:set-rot', rot: 'ccw' }, '*');
                },
              }),
            ]),
          ])
        : d?.server?.nativeConsoleUrl
          ? h('div', { className: 'pdl-host-banner' }, [
              h('span', { text: '想保留全部猫猫流式动效与原生卡片？可切到原生竖屏会话' }),
              h('a', {
                className: 'btn-compact',
                href: d.server.nativeConsoleUrl,
                style: 'text-decoration:none;display:inline-flex;align-items:center;',
                text: '打开原生竖屏 ↗',
              }),
            ])
          : null;

    const mainChildren = [];
    if (state.loading && !d) {
      mainChildren.push(h('div', { className: 'empty-state', text: '正在同步猫猫任务与待审批列表…' }));
    } else if (d) {
      if ((d.decisions || []).length > 0) {
        mainChildren.push(
          h('div', { id: 'decisions-anchor', className: 'section-label' }, [
            h('span', { text: `待你拍板（${d.decisions.length}）` }),
            h('span', { text: holdMs > 0 ? `长按 ${(holdMs / 1000).toFixed(1)}s 防串流误触` : '二次确认防误触' }),
          ]),
          ...(d.decisions || []).map((item) => renderDecisionCard(item, holdMs)),
        );
      }

      for (const ex of d.activeExecutions || []) {
        const confirming = state.confirmStopId === ex.executionId;
        mainChildren.push(
          h('div', { className: 'execution-row' }, [
            h('div', { className: 'execution-main' }, [
              h('span', {
                text: `● ${ex.catName} · ${ex.statusText}${ex.elapsedSec ? ` · ${ex.elapsedSec}s` : ''}`,
              }),
              confirming
                ? null
                : h('button', {
                    type: 'button',
                    className: 'btn-link-stop',
                    text: '中断',
                    onClick: () => {
                      state.confirmStopId = ex.executionId;
                      render();
                    },
                  }),
            ]),
            confirming
              ? h('div', { className: 'decision-actions' }, [
                  h('button', {
                    type: 'button',
                    className: 'btn-touch',
                    text: '保留运行',
                    onClick: () => {
                      state.confirmStopId = null;
                      render();
                    },
                  }),
                  h('button', {
                    type: 'button',
                    className: 'btn-touch danger',
                    text: '确认中断该轮',
                    onClick: () =>
                      runMutation(async () => {
                        state.confirmStopId = null;
                        await rpc('stop-execution', ex);
                      }, '已发送中断请求'),
                  }),
                ])
              : null,
          ]),
        );
      }

      mainChildren.push(
        h('div', { className: 'thread-bar' }, [
          h('div', { className: 'thread-title', text: d.activeThread ? d.activeThread.title : '暂无活跃对话' }),
          h('button', {
            type: 'button',
            className: 'btn-compact',
            text: `切换对话 (${(d.threads || []).length})`,
            onClick: () => {
              state.sheet = 'threads';
              render();
            },
          }),
        ]),
      );

      const msgs = d.activeThread?.messages || [];
      if (!msgs.length) {
        mainChildren.push(
          h('div', { className: 'empty-state', text: '当前对话暂无消息，点下方胶囊或置顶输入推进任务。' }),
        );
      } else {
        mainChildren.push(...msgs.map(renderMessageCard));
      }
    }

    const phrases = d?.config?.quickPhrases || ['继续推进', '跑测试并汇报', '汇总当前进度', '先暂停'];
    const bottomDock = h('footer', { className: 'bottom-dock' }, [
      h(
        'div',
        { className: 'chip-strip' },
        phrases.map((phrase) =>
          h('button', {
            type: 'button',
            className: 'quick-chip',
            text: phrase,
            onClick: () => {
              state.quickPhrase = phrase;
              state.sheet = 'quick-send';
              render();
              scheduleRoutingPreview(phrase);
            },
          }),
        ),
      ),
      h('button', {
        type: 'button',
        className: 'composer-trigger',
        text: state.draft ? `草稿：${state.draft}` : paired ? '写消息给猫猫…' : '轻触在屏幕上方输入（防远程键盘遮挡）…',
        onClick: () => openComposer(),
      }),
    ]);

    const shell = h('div', { className: 'remote-shell' }, [
      state.toast
        ? h('div', {
            className: `toast-banner${state.toast.kind === 'error' ? ' error' : ''}`,
            text: state.toast.text,
          })
        : null,
      topbar,
      pdlBanner,
      h('main', { className: 'main-stream' }, mainChildren),
      bottomDock,
      renderTopSheet(),
    ]);

    if (state.sheet === 'composer') {
      // Preserve active textarea focus during background updates
      const activeId = document.activeElement?.id;
      if (activeId === 'top-composer-input') return;
    }
    syncStandaloneRotation();
    rootEl.replaceChildren(shell);
  }

  /* Finger press-and-drag scroll engine for UU Remote mouse-emulation mode */
  (() => {
    if (paired) return;
    let active = false;
    let engaged = false;
    let pid = null;
    let scroller = null;
    let sx = 0;
    let sy = 0;
    let lx = 0;
    let ly = 0;
    let swallowUntil = 0;

    function toLocal(dx, dy) {
      const s = state.rotScale || 1;
      if (state.rot === 'cw') return { x: dy / s, y: -dx / s };
      if (state.rot === 'ccw') return { x: -dy / s, y: dx / s };
      return { x: dx, y: dy };
    }

    function pickScroller(startEl, vdx, vdy) {
      const preferX = Math.abs(vdx) > Math.abs(vdy);
      for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
        if (preferX && el.scrollWidth > el.clientWidth + 2) {
          const ovx = getComputedStyle(el).overflowX;
          if (ovx === 'auto' || ovx === 'scroll') return el;
        }
        if (!preferX && el.scrollHeight > el.clientHeight + 2) {
          if (el.tagName === 'TEXTAREA') return el;
          const ovy = getComputedStyle(el).overflowY;
          if (ovy === 'auto' || ovy === 'scroll') return el;
        }
      }
      return document.scrollingElement || document.documentElement;
    }

    window.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        const target = e.target && e.target.nodeType === 1 ? e.target : null;
        if (!target) return;
        active = true;
        engaged = false;
        pid = e.pointerId;
        scroller = target;
        sx = lx = e.clientX;
        sy = ly = e.clientY;
      },
      true,
    );

    window.addEventListener(
      'pointermove',
      (e) => {
        if (!active || e.pointerId !== pid) return;
        const total = toLocal(e.clientX - sx, e.clientY - sy);
        if (!engaged) {
          if (Math.hypot(total.x, total.y) < 6.5) return;
          scroller = pickScroller(scroller, total.x, total.y);
          engaged = true;
          lx = e.clientX;
          ly = e.clientY;
          document.documentElement.setAttribute('data-remote-dragging', '1');
        }
        const step = toLocal(e.clientX - lx, e.clientY - ly);
        lx = e.clientX;
        ly = e.clientY;
        if (scroller) scroller.scrollBy({ left: -step.x, top: -step.y, behavior: 'instant' });
        e.preventDefault();
      },
      { capture: true, passive: false },
    );

    const endDrag = (e) => {
      if (!active || (e && pid !== null && e.pointerId !== pid)) return;
      if (engaged) swallowUntil = performance.now() + 250;
      active = false;
      engaged = false;
      pid = null;
      document.documentElement.removeAttribute('data-remote-dragging');
    };
    window.addEventListener('pointerup', endDrag, true);
    window.addEventListener('pointercancel', endDrag, true);
    window.addEventListener(
      'click',
      (e) => {
        if (performance.now() < swallowUntil) {
          swallowUntil = 0;
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true,
    );
  })();

  window.addEventListener('resize', () => {
    if (state.rot !== 'off') syncStandaloneRotation();
  });

  void refreshDashboard(false);
  pollTimer = setInterval(() => {
    if (paired && document.hidden) return;
    if (paired && (state.sheet || state.rejectingId || state.busy)) void checkSession();
    else if (!state.sheet && !state.rejectingId && !state.busy) {
      void refreshDashboard(true);
    }
  }, 6000);
  if (paired) {
    const resume = () => {
      if (document.hidden) return;
      if (state.busy || state.sheet || state.rejectingId) void checkSession();
      else void refreshDashboard(true);
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', () => {
      state.connected = false;
      render();
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) location.reload();
    });
  }
  window.addEventListener('beforeunload', () => clearInterval(pollTimer));
})();
