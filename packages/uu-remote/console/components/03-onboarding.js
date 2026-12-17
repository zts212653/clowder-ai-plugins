/* official.uu-remote — First-run guide: prepare UU on the PC, connect the phone, enable WeChat */
(function () {
  'use strict';

  const PLUGIN_ID = 'official.uu-remote';
  const GUIDE_ENTRY = 'plugin:official.uu-remote/uu-remote-guide';
  const ROTATE_ENTRY = 'plugin:official.uu-remote/uu-remote';
  const STORAGE_KEY = 'clowder.uuRemote.setup.v1';
  const RPC_PATH = '/api/plugins/official.uu-remote/panel/rpc';
  const PLUGIN_PATH = '/api/plugin-manager/plugins/official.uu-remote';
  const CONFIG_PATH = '/api/plugin-manager/plugins/official.uu-remote/contributions/configuration';
  const POLL_MS = 2500;
  const UU_DOWNLOAD_URL = 'https://uuyc.163.com/download/';
  const UU_WINDOWS_DIRECT_URL = 'https://adl.netease.com/d/g/uuremote/c/gw?type=pc';
  const UU_ANDROID_URL = 'https://adl.netease.com/d/g/uuremote/c/gw?type=android';
  const UU_IOS_URL = 'https://apps.apple.com/cn/app/id1642306791';
  const QR_ANDROID = 'data:image/png;base64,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';
  const QR_IOS = 'data:image/png;base64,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';
  const STEP_TITLES = ['电脑准备', '连接手机', '通知设置'];
  const STEP_KEYS = ['computer', 'phone', 'wechat'];

  if (window.__CLOWDER_UU_SETUP__) {
    window.__CLOWDER_UU_SETUP__.refresh();
    return;
  }

  const state = {
    open: false,
    session: 0,
    step: 0,
    status: null,
    statusLoading: false,
    statusError: '',
    actionError: '',
    busy: '',
    wechatThreadId: '',
    wechatPhase: 'idle',
    wechatError: '',
    wechatNotice: '',
    wechatTestedThread: '',
    wechatFormForced: false,
    reviewing: false,
    testNotice: '',
    testError: '',
    saveBusy: false,
    pollInFlight: false,
    overlay: null,
    pollTimer: null,
    advanceTimer: null,
    autoTimer: null,
    autoAttempts: 0,
    autoDone: false,
    lastFocus: null,
  };

  const csrfByOrigin = new Map();
  let resolvedOrigin = null;

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function readSetupRecord() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSetupRecord(patch) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readSetupRecord(), ...patch }));
    } catch {
      /* storage can be unavailable in hardened webviews */
    }
  }

  function apiOrigins() {
    const origins = [];
    const add = (value) => {
      if (typeof value !== 'string' || !value.trim()) return;
      try {
        const parsed = new URL(value.trim(), location.href);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
        if (!origins.includes(parsed.origin)) origins.push(parsed.origin);
      } catch {
        /* ignore malformed runtime hints */
      }
    };
    const bridge = window.desktopBridge && window.desktopBridge.apiOrigin;
    add(bridge);
    add(document.documentElement.getAttribute('data-cat-cafe-api-origin'));
    if (/^https?:$/.test(location.protocol) && (location.port === '3003' || location.port === '3004')) {
      add(location.protocol + '//' + location.hostname + ':3004');
    }
    add(location.origin);
    return origins;
  }

  async function ensureCsrf(origin, force = false) {
    if (!force && csrfByOrigin.has(origin)) return csrfByOrigin.get(origin);
    const response = await fetch(origin + '/api/session', {
      method: 'GET',
      credentials: 'include',
      headers: { accept: 'application/json' },
      cache: 'no-store',
    });
    if (!response.ok) {
      const error = new Error('Clowder 本地会话不可用（' + response.status + '）');
      error.status = response.status;
      throw error;
    }
    const body = await response.json().catch(() => null);
    const token = body && typeof body.csrfToken === 'string' ? body.csrfToken : '';
    if (!token) throw new Error('Clowder 本地会话没有返回 CSRF 令牌');
    csrfByOrigin.set(origin, token);
    return token;
  }

  async function resolveOrigin() {
    if (resolvedOrigin) return resolvedOrigin;
    let lastError = null;
    for (const origin of apiOrigins()) {
      try {
        await ensureCsrf(origin, true);
        const response = await fetch(origin + PLUGIN_PATH, {
          method: 'GET',
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
        });
        if (!response.ok) {
          const error = new Error('Clowder 插件信息不可用（' + response.status + '）');
          error.status = response.status;
          lastError = error;
          continue;
        }
        const body = await response.json().catch(() => null);
        if (!body || typeof body !== 'object' || !body.plugin) {
          lastError = new Error('Clowder 插件信息不可用');
          continue;
        }
        resolvedOrigin = origin;
        return origin;
      } catch (error) {
        csrfByOrigin.delete(origin);
        lastError = error;
      }
    }
    throw lastError || new Error('无法连接本机 Clowder');
  }

  async function requestHost(path, options = {}) {
    const origin = await resolveOrigin();
    const method = String(options.method || 'GET').toUpperCase();
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const execute = async (refreshCsrf) => {
      let csrf = '';
      if (method !== 'GET' && method !== 'HEAD') {
        csrf = await ensureCsrf(origin, refreshCsrf);
      }
      const response = await fetch(origin + path, {
        method,
        credentials: 'include',
        headers: {
          accept: 'application/json',
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
        },
        ...(payload !== undefined ? { body: payload } : {}),
        cache: 'no-store',
      });
      const raw = await response.text();
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        data = null;
      }
      if (!response.ok) {
        const error = new Error(
          (data && (data.error || data.message)) || 'Clowder 请求失败（' + response.status + '）',
        );
        error.status = response.status;
        error.code = data && data.code;
        throw error;
      }
      if (data === null) {
        const error = new Error('Clowder 返回了无法解析的响应');
        error.status = response.status;
        throw error;
      }
      return data;
    };
    try {
      return await execute(false);
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        csrfByOrigin.delete(origin);
        return execute(true);
      }
      throw error;
    }
  }

  async function pluginRpc(op, payload) {
    const data = await requestHost(RPC_PATH, {
      method: 'POST',
      body: { op, payload: payload || {} },
    });
    if (data && typeof data === 'object' && data.error) throw new Error(String(data.error));
    if (data && data.ok === true) return data.result;
    return data;
  }

  function friendlyError(error, secretHint) {
    let message = error && typeof error.message === 'string' ? error.message : String(error || '');
    if (secretHint && secretHint.length >= 8) message = message.split(secretHint).join('***');
    const status = error && Number.isInteger(error.status) ? error.status : 0;
    if (status === 401 || status === 403) {
      return '当前 Clowder 会话没有权限完成这个操作，请刷新页面后重试，或在插件设置里手动配置。';
    }
    if (/Failed to fetch|NetworkError|fetch failed|Load failed/i.test(message)) {
      return '无法连接本机 Clowder，请刷新页面后重试。';
    }
    return message || '操作没有成功，请重试。';
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function safeText(value) {
    return esc(value);
  }

  function button(label, action, options) {
    const opts = options || {};
    const classes = ['uu-setup-btn'];
    if (opts.primary) classes.push('uu-setup-btn-primary');
    if (opts.quiet) classes.push('uu-setup-btn-quiet');
    if (opts.small) classes.push('uu-setup-btn-small');
    const attrs = [
      'type="button"',
      'class="' + classes.join(' ') + '"',
      'data-uu-setup-action="' + esc(action) + '"',
      opts.step !== undefined ? 'data-step="' + Number(opts.step) + '"' : '',
      opts.disabled ? 'disabled' : '',
      opts.ariaLabel ? 'aria-label="' + esc(opts.ariaLabel) + '"' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return '<button ' + attrs + '>' + esc(label) + '</button>';
  }

  function externalButton(label, href, options) {
    const opts = options || {};
    const classes = ['uu-setup-btn'];
    if (opts.primary) classes.push('uu-setup-btn-primary');
    if (opts.quiet) classes.push('uu-setup-btn-quiet');
    if (opts.small) classes.push('uu-setup-btn-small');
    return (
      '<a class="' +
      classes.join(' ') +
      '" href="' +
      esc(href) +
      '" target="_blank" rel="noopener noreferrer">' +
      esc(label) +
      '</a>'
    );
  }

  function inlineLink(label, href) {
    return (
      '<a class="uu-setup-link" href="' +
      esc(href) +
      '" target="_blank" rel="noopener noreferrer">' +
      esc(label) +
      '</a>'
    );
  }

  function note(tone, contentHtml, mark, attributes) {
    const icon = mark || (tone === 'ok' ? '✓' : tone === 'bad' ? '!' : tone === 'warn' ? '!' : 'ℹ');
    return (
      '<div class="uu-setup-note"' +
      (tone ? ' data-tone="' + esc(tone) + '"' : '') +
      (attributes || '') +
      ' role="status"><span class="uu-setup-note-mark" aria-hidden="true">' +
      esc(icon) +
      '</span><div>' +
      contentHtml +
      '</div></div>'
    );
  }

  function statusRow(row) {
    const detail = row.detail
      ? '<span class="uu-setup-status-detail">' + esc(row.detail) + '</span>'
      : '';
    const tone = row.state === 'ok' ? 'ok' : row.state === 'warn' ? 'warn' : '';
    const badge = row.badge
      ? '<span class="uu-setup-badge"' + (tone ? ' data-tone="' + tone + '"' : '') + '>' + esc(row.badge) + '</span>'
      : '';
    return (
      '<div class="uu-setup-status-row" data-state="' +
      esc(row.state || 'off') +
      '"><span class="uu-setup-status-icon" aria-hidden="true">' +
      esc(row.icon || '·') +
      '</span><span class="uu-setup-status-main"><span class="uu-setup-status-label">' +
      esc(row.label) +
      '</span>' +
      detail +
      '</span>' +
      badge +
      '</div>'
    );
  }

  function currentStep() {
    return state.step >= 1 && state.step <= 3 ? state.step : 1;
  }

  function wechatView() {
    const status = state.status || {};
    const allComplete = Boolean(status.allComplete);
    if (allComplete && !state.reviewing && !state.wechatFormForced) return 'completion';
    if (status.pushConfigured && !state.wechatFormForced) return 'configured';
    return 'form';
  }

  function selectedWechatThreadId(personal) {
    const threads = Array.isArray(personal && personal.threads) ? personal.threads : [];
    if (state.wechatThreadId && threads.some(function (thread) {
      return thread.threadId === state.wechatThreadId;
    })) {
      return state.wechatThreadId;
    }
    if (personal && personal.selectedThreadId && threads.some(function (thread) {
      return thread.threadId === personal.selectedThreadId;
    })) {
      return personal.selectedThreadId;
    }
    return threads[0] ? threads[0].threadId : '';
  }

  function syncWechatThreadSelection(status) {
    const personal = status && status.wechatPersonal;
    const threads = Array.isArray(personal && personal.threads) ? personal.threads : [];
    if (state.wechatThreadId && !threads.some(function (thread) {
      return thread.threadId === state.wechatThreadId;
    })) {
      state.wechatThreadId = '';
      if (state.wechatPhase === 'sent') {
        state.wechatPhase = 'idle';
        state.wechatNotice = '';
        state.wechatTestedThread = '';
      }
    }
    if (!state.wechatThreadId) state.wechatThreadId = selectedWechatThreadId(personal);
  }

  function renderHeader() {
    const step = currentStep();
    const steps = (state.status && state.status.steps) || {};
    const tabs = STEP_TITLES.map(function (title, index) {
      const number = index + 1;
      const done = Boolean(steps[STEP_KEYS[index]]);
      const active = step === number;
      return (
        '<li role="none"><button type="button" class="uu-setup-step" role="tab" data-uu-setup-action="goto" data-step="' +
        number +
        '"' +
        (active ? ' data-active="1" aria-current="step"' : '') +
        (done ? ' data-done="1"' : '') +
        '><span class="uu-setup-step-dot" aria-hidden="true">' +
        (done ? '✓' : number) +
        '</span><span class="uu-setup-step-label">' +
        esc(title) +
        '</span></button></li>'
      );
    }).join('');
    return (
      '<div class="uu-setup-head">' +
      '<p class="uu-setup-eyebrow">🐾 带猫出门</p>' +
      '<h2 class="uu-setup-title" id="uu-setup-title">三步，把猫猫装进口袋</h2>' +
      '<p class="uu-setup-subtitle">用 UU 远程把猫猫带到手机，用 WeChat Personal Connector 接收提醒。</p>' +
      '<button type="button" class="uu-setup-close" data-uu-setup-action="close" aria-label="稍后设置">×</button>' +
      '<ol class="uu-setup-steps" role="tablist" aria-label="设置步骤">' +
      tabs +
      '</ol></div>'
    );
  }

  function stepOneMode() {
    const status = state.status;
    if (!status) return 'checking';
    if (status.uuRunning) return 'running';
    if (status.uuDisplaySupported === false || status.uuInstallKnown === false) return 'unknown';
    if (status.uuInstalled) return 'installed';
    return 'missing';
  }

  function renderStepOne() {
    const status = state.status;
    const mode = stepOneMode();
    const version = status && status.uuVersion ? ' · v' + status.uuVersion : '';
    const busy = state.busy === 'refresh' || state.busy === 'launch';
    const rows = [];
    rows.push(
      statusRow({
        state: 'ok',
        icon: '✓',
        label: 'Clowder AI',
        detail: '猫猫会话和插件服务正在运行',
        badge: '已就绪',
      }),
    );
    if (mode === 'checking') {
      rows.push(
        statusRow({
          state: 'off',
          icon: '…',
          label: 'UU 远程电脑端',
          detail: '正在检查安装和运行状态…',
          badge: '检测中',
        }),
      );
    } else if (mode === 'running') {
      rows.push(
        statusRow({
          state: 'ok',
          icon: '✓',
          label: 'UU 远程电脑端',
          detail: '已安装并正在运行' + version,
          badge: '运行中',
        }),
      );
    } else if (mode === 'installed') {
      rows.push(
        statusRow({
          state: 'warn',
          icon: '!',
          label: 'UU 远程电脑端',
          detail: '已安装' + version + '，还没有启动',
          badge: '待启动',
        }),
      );
    } else if (mode === 'unknown') {
      rows.push(
        statusRow({
          state: 'warn',
          icon: '?',
          label: 'UU 远程电脑端',
          detail: status && status.uuInstalled ? '已安装，但暂时无法确认运行状态' : '暂时无法确认安装状态，请手动打开 UU 远程',
          badge: '待确认',
        }),
      );
    } else {
      rows.push(
        statusRow({
          state: 'bad',
          icon: '!',
          label: 'UU 远程电脑端',
          detail: '没有检测到电脑端 UU 远程',
          badge: '待安装',
        }),
      );
    }

    let actions = '';
    if (mode === 'installed') {
      actions =
        (status && status.canLaunchUu
          ? button(busy ? '启动中…' : '启动 UU 远程', 'launch-uu', {
              primary: true,
              disabled: busy || state.saveBusy,
            })
          : '') +
        button(busy ? '正在检测…' : '重新检测', 'refresh-status', {
          small: true,
          disabled: busy || state.statusLoading,
        });
    } else if (mode === 'missing') {
      actions =
        externalButton('打开 UU 官网下载', UU_DOWNLOAD_URL, { primary: true }) +
        button(busy ? '正在检测…' : '重新检测', 'refresh-status', {
          small: true,
          disabled: busy || state.statusLoading,
        });
    } else if (mode === 'unknown') {
      actions =
        button(busy ? '正在检测…' : '重新检测', 'refresh-status', {
          primary: true,
          disabled: busy || state.statusLoading,
        }) +
        externalButton('打开 UU 官网', UU_DOWNLOAD_URL, { quiet: true });
    } else if (mode === 'running') {
      actions = button('重新检测', 'refresh-status', {
        small: true,
        disabled: busy || state.statusLoading,
      });
    }

    const notes = [];
    if (state.statusError) {
      notes.push(note('bad', safeText(state.statusError)));
    }
    if (state.actionError) {
      notes.push(note('bad', safeText(state.actionError)));
    }
    if (state.busy === 'launch') {
      notes.push(note('', '正在启动 UU 远程，并等待它完成启动…'));
    } else if (state.busy === 'refresh') {
      notes.push(note('', '正在重新检测 UU 远程状态…'));
    }
    if (mode === 'running') {
      notes.push(note('ok', 'UU 远程电脑端已经就绪。下一步在手机上安装 UU 远程，并连接这台电脑。'));
    } else if (mode === 'installed') {
      notes.push(
        note(
          'warn',
          status && status.canLaunchUu
            ? 'UU 远程已经装好，但还没有启动。点「启动 UU 远程」，启动后这里会自动更新。'
            : 'UU 远程已经装好，但还没有启动。请从开始菜单打开 UU 远程，再点「重新检测」。',
        ),
      );
    } else if (mode === 'unknown') {
      notes.push(
        note(
          'warn',
          '暂时无法自动确认 UU 状态。请直接打开 UU 远程；如果需要安装，可以前往官方下载页。',
        ),
      );
    } else if (mode === 'missing') {
      notes.push(
        note(
          'warn',
          'UU 远程电脑端是免费官方软件。安装后回到这里点「重新检测」。' +
            (status && status.uuInstallSupported === false
              ? ' 当前系统不支持自动检测，请手动确认 UU 已安装并打开。'
              : ''),
        ),
      );
    }
    if (mode === 'missing' || mode === 'unknown') {
      notes.push(
        '<p class="uu-setup-hint">也可以 ' +
          inlineLink('直接下载 Windows 安装包', UU_WINDOWS_DIRECT_URL) +
          '。安装完成后回来重新检测。</p>',
      );
    }

    return (
      '<h3 class="uu-setup-heading" tabindex="-1">先把电脑准备好</h3>' +
      '<p class="uu-setup-lead">UU 远程负责把手机画面送到这台电脑。装好并启动它，Clowder 会自动接上。</p>' +
      '<div class="uu-setup-status">' +
      rows.join('') +
      '</div>' +
      (actions ? '<div class="uu-setup-actions">' + actions + '</div>' : '') +
      notes.join('')
    );
  }

  function renderStepTwo() {
    const status = state.status;
    const busy = state.busy === 'refresh' || state.busy === 'launch';
    let phoneRow;
    if (!status && state.statusLoading) {
      phoneRow = statusRow({
        state: 'off',
        icon: '…',
        label: '手机连接',
        detail: '正在等待检测结果…',
        badge: '检测中',
      });
    } else if (status && status.uuSessionActive) {
      phoneRow = statusRow({
        state: 'ok',
        icon: '✓',
        label: '手机连接',
        detail: '已经检测到手机连接',
        badge: '已连接',
      });
    } else if (status && status.uuDisplaySupported === false) {
      phoneRow = statusRow({
        state: 'warn',
        icon: '?',
        label: '手机连接',
        detail: '当前环境无法自动检测手机连接',
        badge: '待确认',
      });
    } else if (status && status.uuRunning === false) {
      phoneRow = statusRow({
        state: 'warn',
        icon: '!',
        label: '手机连接',
        detail: '电脑端 UU 还没有运行，可以先回到上一步启动',
        badge: '待连接',
      });
    } else {
      phoneRow = statusRow({
        state: 'warn',
        icon: '…',
        label: '手机连接',
        detail: '等待手机连接这台电脑…',
        badge: '等待中',
      });
    }

    const notes = [];
    if (state.statusError) notes.push(note('bad', safeText(state.statusError)));
    if (state.actionError) notes.push(note('bad', safeText(state.actionError)));
    if (status && status.uuSessionActive) {
      const hasPush = Boolean(status.pushConfigured);
      notes.push(
        note(
          'ok',
          state.advanceTimer
            ? hasPush
              ? '已经检测到手机连接，马上带你进入通知设置…'
              : '已经检测到手机连接，马上带你进入微信通知设置…'
            : hasPush
              ? '已经检测到手机连接。下一步可以查看或改用微信通知。'
              : '已经检测到手机连接。继续设置微信通知，之后就可以出门了。',
        ),
      );
    } else if (status && status.uuDisplaySupported === false) {
      notes.push(
        note('warn', '当前环境无法自动识别手机连接。确认手机已连上后，直接点「下一步」即可。'),
      );
    } else {
      notes.push(
        note('', '还没有检测到连接？确认电脑端 UU 已运行后点「重新检测」，也可以先继续设置微信通知。'),
      );
    }

    return (
      '<span class="uu-setup-pill">手机扫码下载 UU 远程</span>' +
      '<h3 class="uu-setup-heading" tabindex="-1">在手机上装 UU，并连上这台电脑</h3>' +
      '<p class="uu-setup-lead">扫下面的二维码下载手机端。安装后用和电脑相同的账号登录，选择这台电脑连接。</p>' +
      '<div class="uu-setup-qrs">' +
      '<div class="uu-setup-qr">' +
      '<img src="' +
      QR_ANDROID +
      '" alt="Android 版 UU 远程下载二维码" />' +
      '<span class="uu-setup-qr-name">Android 手机</span>' +
      '<span class="uu-setup-qr-hint">用微信或相机扫码</span>' +
      '<a href="' +
      UU_ANDROID_URL +
      '" target="_blank" rel="noopener noreferrer">打不开？点这里下载</a>' +
      '</div>' +
      '<div class="uu-setup-qr">' +
      '<img src="' +
      QR_IOS +
      '" alt="iPhone 版 UU 远程下载二维码" />' +
      '<span class="uu-setup-qr-name">iPhone / iPad</span>' +
      '<span class="uu-setup-qr-hint">用微信或相机扫码</span>' +
      '<a href="' +
      UU_IOS_URL +
      '" target="_blank" rel="noopener noreferrer">打不开？前往 App Store</a>' +
      '</div>' +
      '</div>' +
      '<ol class="uu-setup-how">' +
      '<li><span class="uu-setup-how-num" aria-hidden="true">1</span><span>在手机上安装并打开 <strong>网易 UU 远程</strong>。</span></li>' +
      '<li><span class="uu-setup-how-num" aria-hidden="true">2</span><span>用和电脑相同的账号登录。</span></li>' +
      '<li><span class="uu-setup-how-num" aria-hidden="true">3</span><span>选择这台电脑并连接；需要时在 UU 里开启「虚拟屏」或「竖屏」。</span></li>' +
      '</ol>' +
      '<div class="uu-setup-status">' +
      phoneRow +
      '</div>' +
      '<div class="uu-setup-actions">' +
      button(busy ? '正在检测…' : '重新检测', 'refresh-status', {
        small: true,
        disabled: busy || state.statusLoading,
      }) +
      '</div>' +
      notes.join('')
    );
  }

  function renderCompletion() {
    const status = state.status || {};
    const wechat = status.pushChannel === 'wechat-personal';
    const channel = wechat ? '微信个人连接器' : '手机通知';
    const channelDetail = wechat
      ? 'WeChat Personal Connector · 已绑定微信会话'
      : status.pushChannelLabel || '已开启';
    return (
      '<div class="uu-setup-complete">' +
      '<span class="uu-setup-complete-icon" aria-hidden="true">✓</span>' +
      '<h3 class="uu-setup-complete-title" tabindex="-1">全部就绪，带猫出门吧</h3>' +
      '<p class="uu-setup-lead">' +
      (wechat
        ? '手机已经连上，猫猫的提醒会通过 WeChat Personal Connector 发到你的微信。以后打开 Clowder 就能直接用，不需要重复设置。'
        : '手机已经连上，猫猫的提醒也会发到你的手机。以后打开 Clowder 就能直接用，不需要重复设置。') +
      '</p></div>' +
      '<div class="uu-setup-status">' +
      statusRow({
        state: 'ok',
        icon: '✓',
        label: 'UU 远程电脑端',
        detail: '已安装并运行' + (status.uuVersion ? ' · v' + status.uuVersion : ''),
        badge: '就绪',
      }) +
      statusRow({
        state: 'ok',
        icon: '✓',
        label: '手机连接',
        detail: 'UU 虚拟屏已经连接',
        badge: '已连接',
      }) +
      statusRow({
        state: 'ok',
        icon: '✓',
        label: channel,
        detail: channelDetail,
        badge: '已开启',
      }) +
      '</div>' +
      note('', '猫猫只在需要你拍板、@你或长任务完成时提醒，日常聊天不会刷屏。')
    );
  }

  function renderConfigured() {
    const status = state.status || {};
    const wechat = status.pushChannel === 'wechat-personal';
    const label = status.pushChannelLabel || (wechat ? '微信个人连接器' : '手机通知');
    const busyTest = state.busy === 'push-test';
    const notes = [];
    if (state.testNotice) {
      notes.push(note('ok', safeText(state.testNotice)));
    }
    if (state.testError) {
      notes.push(note('bad', safeText(state.testError)));
    }
    if (state.wechatNotice) {
      notes.push(note('ok', safeText(state.wechatNotice)));
    }
    if (!status.uuSessionActive) {
      notes.push(note('warn', '手机还没有连接。连接 UU 后，猫猫的提醒会正常发出。'));
    }
    return (
      '<span class="uu-setup-pill">' + (wechat ? '微信个人连接器已开启' : '当前通道：' + esc(label)) + '</span>' +
      '<h3 class="uu-setup-heading" tabindex="-1">' +
      (wechat ? '猫猫找你时，微信会响' : '手机通知已经开启') +
      '</h3>' +
      '<p class="uu-setup-lead">' +
      (wechat
        ? '猫猫需要你拍板、@你或长任务完成时，会通过 WeChat Personal Connector 发到你已绑定的微信会话。'
        : '当前使用 <strong>' + esc(label) + '</strong> 接收提醒。也可以改用 WeChat Personal Connector，直接在你已有的微信里接收提醒。') +
      '</p>' +
      '<div class="uu-setup-card-panel">' +
      statusRow({
        state: 'ok',
        icon: '✓',
        label: wechat ? '微信个人连接器' : '手机通知',
        detail: wechat ? 'WeChat Personal Connector · 微信会话已绑定' : label,
        badge: '已开启',
      }) +
      '<div class="uu-setup-actions">' +
      button(busyTest ? '正在发送测试…' : '发送测试通知', 'send-current-test', {
        disabled: busyTest || state.saveBusy,
      }) +
      button(wechat ? '更换通知会话' : '改用微信个人连接器', 'switch-wechat-form', {
        quiet: wechat,
        primary: !wechat,
        disabled: busyTest || state.saveBusy,
      }) +
      '</div>' +
      notes.join('') +
      '</div>'
    );
  }

  function renderWechatForm() {
    const status = state.status || {};
    const personal = status.wechatPersonal || {};
    const configured = Boolean(status.pushConfigured);
    const phase = state.wechatPhase;
    const sending = phase === 'sending';
    const sent = phase === 'sent';
    const saving = state.saveBusy;
    const threads = Array.isArray(personal.threads) ? personal.threads : [];
    const selectedId = selectedWechatThreadId(personal);
    const changingThread =
      configured && state.wechatFormForced && status.pushChannel === 'wechat-personal';
    const notes = [];
    if (state.wechatError) {
      notes.push(note('bad', safeText(state.wechatError), null, ' data-uu-setup-wechat-error="1"'));
    }
    if (sent && state.wechatNotice) {
      notes.push(note('ok', safeText(state.wechatNotice)));
    }
    const replaceNote =
      configured && state.wechatFormForced
        ? note(
            'warn',
            changingThread
              ? '保存后会更换微信通知会话；提醒会发到选中的新会话。'
              : '保存后会替换当前的通知通道' +
                  (status.pushChannelLabel ? '（当前：' + esc(status.pushChannelLabel) + '）' : '') +
                  '。',
          )
        : '';
    const refreshButton = button('重新检测', 'refresh-status', {
      small: true,
      disabled: sending || saving,
    });
    let controls = '';
    if (!personal.known) {
      controls =
        note('warn', '暂时无法读取 WeChat Personal Connector 状态。请确认插件已安装并启用，然后重新检测。') +
        '<div class="uu-setup-actions">' +
        refreshButton +
        '</div>';
    } else if (!personal.installed) {
      controls =
        note('warn', '还没有安装 WeChat Personal Connector。') +
        '<p class="uu-setup-hint">打开 Clowder「设置 → 插件」安装并启用 <strong>WeChat Personal Connector</strong>，按它的说明用微信扫码登录，然后回来点「重新检测」。</p>' +
        '<div class="uu-setup-actions">' +
        refreshButton +
        '</div>';
    } else if (!personal.enabled) {
      controls =
        note('warn', 'WeChat Personal Connector 已安装，但还没有启用。') +
        '<p class="uu-setup-hint">打开 Clowder「设置 → 插件」启用它，必要时在它的设置里用微信扫码登录；完成后回来点「重新检测」。</p>' +
        '<div class="uu-setup-actions">' +
        refreshButton +
        '</div>';
    } else if (!personal.configReady) {
      controls =
        note('warn', 'WeChat Personal Connector 还没有完成微信登录。') +
        '<p class="uu-setup-hint">打开它的插件设置，用微信扫码登录并启用，然后回来点「重新检测」。</p>' +
        '<div class="uu-setup-actions">' +
        refreshButton +
        '</div>';
    } else if (threads.length === 0) {
      controls =
        note('warn', '已经连上连接器，但还没有绑定微信会话。') +
        '<p class="uu-setup-hint">现在用你的微信给 WeChat Personal Connector 发一条消息。收到后这里会自动出现「微信通知会话」，再把提醒发到你的微信。</p>' +
        '<div class="uu-setup-actions">' +
        refreshButton +
        '</div>' +
        note('', '正在等待微信绑定；留在此页面即可，检测到会话后会自动更新。');
    } else {
      const options = threads
        .map(function (thread) {
          return (
            '<option value="' +
            esc(thread.threadId) +
            '"' +
            (thread.threadId === selectedId ? ' selected' : '') +
            '>' +
            esc(thread.title) +
            '</option>'
          );
        })
        .join('');
      const actions = sent
        ? button(saving ? '正在保存…' : '我收到了，开启微信提醒', 'confirm-wechat', {
            primary: true,
            disabled: saving || sending,
          }) +
          button('重新发送测试', 'resend-wechat-test', {
            quiet: true,
            disabled: saving || sending,
          })
        : button(sending ? '正在发送测试…' : '发送测试提醒', 'send-wechat-test', {
            primary: true,
            disabled: sending || saving || !selectedId,
          });
      controls =
        '<label class="uu-setup-field">' +
        '<span class="uu-setup-label">通知发到这条微信会话</span>' +
        '<select class="uu-setup-input" data-uu-setup-wechat-thread' +
        (sending || saving ? ' disabled' : '') +
        '>' +
        options +
        '</select>' +
        '</label>' +
        '<p class="uu-setup-hint">WeChat Personal Connector 会把提醒转发到对应的微信聊天。建议单独用一条微信会话接收通知，避免和日常聊天混在一起。</p>' +
        '<div class="uu-setup-actions">' +
        actions +
        '</div>';
      controls += '<div class="uu-setup-actions">' + refreshButton + '</div>';
    }

    return (
      '<span class="uu-setup-pill">推荐 · 用已有的微信接收</span>' +
      '<h3 class="uu-setup-heading" tabindex="-1">' +
      (changingThread
        ? '更换微信通知会话'
        : configured && state.wechatFormForced
          ? '改用微信个人连接器'
          : '用微信接收猫猫提醒') +
      '</h3>' +
      '<p class="uu-setup-lead">通过 <strong>WeChat Personal Connector</strong>，猫猫的提醒会发到你的微信；不需要额外注册推送服务，也没有每日 5 条额度。需要先让连接器绑定一条微信会话。</p>' +
      replaceNote +
      '<div class="uu-setup-card-panel">' +
      controls +
      '</div>' +
      '<div class="uu-setup-form">' +
      notes.join('') +
      '</div>'
    );
  }

  function renderStepThree() {
    const view = wechatView();
    if (view === 'completion') return renderCompletion();
    if (view === 'configured') return renderConfigured();
    return renderWechatForm();
  }

  function renderFooter() {
    const step = currentStep();
    const status = state.status || {};
    if (step === 1) {
      return (
        '<div class="uu-setup-foot">' +
        '<span class="uu-setup-foot-note">准备完成后继续；手机端 UU 在下一步扫码下载。</span>' +
        '<div class="uu-setup-foot-actions">' +
        button('下一步：连接手机', 'next', { primary: true }) +
        '</div></div>'
      );
    }
    if (step === 2) {
      const hasPush = Boolean(status.pushConfigured);
      return (
        '<div class="uu-setup-foot">' +
        '<span class="uu-setup-foot-note">' +
        (status.uuSessionActive
          ? hasPush
            ? '已检测到手机连接，下一步可以查看或改用微信通知。'
            : '已检测到手机连接，继续设置微信通知。'
          : '还没连接也可以先继续设置通知。') +
        '</span>' +
        '<div class="uu-setup-foot-actions">' +
        button('上一步', 'prev', { quiet: true }) +
        button(hasPush ? '下一步：通知设置' : '下一步：开启微信通知', 'next', { primary: true }) +
        '</div></div>'
      );
    }
    const view = wechatView();
    if (view === 'completion') {
      return (
        '<div class="uu-setup-foot">' +
        '<span class="uu-setup-foot-note">以后点左侧「带猫出门」可重新打开这个向导。</span>' +
        '<div class="uu-setup-foot-actions">' +
        button('检查设置', 'review', { quiet: true }) +
        button('开始使用', 'finish', { primary: true }) +
        '</div></div>'
      );
    }
    if (view === 'configured') {
      return (
        '<div class="uu-setup-foot">' +
        '<span class="uu-setup-foot-note">可在插件设置里更换通知方式或关闭通知。</span>' +
        '<div class="uu-setup-foot-actions">' +
        button('上一步', 'prev', { quiet: true }) +
        button('完成', 'finish', { primary: true }) +
        '</div></div>'
      );
    }
    const configured = Boolean(status.pushConfigured);
    return (
      '<div class="uu-setup-foot">' +
      '<span class="uu-setup-foot-note">通知只发送待办、@你和长任务完成，不会刷屏。</span>' +
      '<div class="uu-setup-foot-actions">' +
      button('上一步', 'prev', { quiet: true }) +
      (configured && state.wechatFormForced
        ? button('返回已开启的通知', 'cancel-wechat-form', { quiet: true })
        : button('暂不开启，先开始使用', 'skip-wechat', { quiet: true })) +
      '</div></div>'
    );
  }

  function focusTokenFor(element) {
    if (!element || !state.overlay || !state.overlay.contains(element)) return null;
    if (element.classList && element.classList.contains('uu-setup-close')) return 'close';
    if (
      element.classList &&
      (element.classList.contains('uu-setup-heading') || element.classList.contains('uu-setup-complete-title'))
    ) {
      return 'heading';
    }
    if (element.getAttribute) {
      const action = element.getAttribute('data-uu-setup-action');
      if (action) {
        const step = element.getAttribute('data-step') || '';
        return 'action:' + action + ':' + step;
      }
    }
    return null;
  }

  function focusByToken(token) {
    if (!token || !state.overlay) return false;
    let element = null;
    if (token === 'close') element = state.overlay.querySelector('.uu-setup-close');
    else if (token === 'heading') {
      element = state.overlay.querySelector('.uu-setup-heading, .uu-setup-complete-title');
    } else if (typeof token === 'string' && token.startsWith('action:')) {
      const parts = token.split(':');
      const action = parts[1] || '';
      const step = parts[2] || '';
      const candidates = Array.from(state.overlay.querySelectorAll('[data-uu-setup-action]'));
      element =
        candidates.find(
          (candidate) =>
            candidate.getAttribute('data-uu-setup-action') === action &&
            (!step || candidate.getAttribute('data-step') === step),
        ) || null;
    }
    if (!element) return false;
    try {
      element.focus({ preventScroll: true });
    } catch {
      try {
        element.focus();
      } catch {
        return false;
      }
    }
    return true;
  }

  function render(options) {
    if (!state.open || !state.overlay) return;
    const opts = options || {};
    const overlay = state.overlay;
    const active = document.activeElement && overlay.contains(document.activeElement) ? document.activeElement : null;
    const token = opts.focusToken !== undefined ? opts.focusToken : focusTokenFor(active);
    const oldBody = overlay.querySelector('.uu-setup-body');
    const scrollTop = oldBody && opts.preserveScroll !== false ? oldBody.scrollTop : 0;
    const step = currentStep();
    overlay.innerHTML =
      '<div class="uu-setup-card" role="dialog" aria-modal="true" aria-labelledby="uu-setup-title" tabindex="-1">' +
      renderHeader() +
      '<div class="uu-setup-body">' +
      (step === 1 ? renderStepOne() : step === 2 ? renderStepTwo() : renderStepThree()) +
      '</div>' +
      renderFooter() +
      '</div>';
    const newBody = overlay.querySelector('.uu-setup-body');
    if (newBody && scrollTop > 0) newBody.scrollTop = scrollTop;
    if (opts.focusToken) {
      focusByToken(opts.focusToken);
    } else if (token) {
      if (!focusByToken(token) && !focusByToken('heading')) focusByToken('close');
    }
  }

  function ensureOverlay() {
    if (state.overlay && state.overlay.isConnected) return;
    const overlay = document.createElement('div');
    overlay.className = 'uu-setup-overlay';
    overlay.setAttribute('data-uu-setup', '1');
    overlay.addEventListener('click', onOverlayClick);
    overlay.addEventListener('change', onOverlayChange);
    overlay.addEventListener('keydown', onOverlayKeydown);
    overlay.addEventListener('pointerdown', function (event) {
      event.stopPropagation();
    });
    overlay.addEventListener('mousedown', function (event) {
      event.stopPropagation();
    });
    document.body.appendChild(overlay);
    state.overlay = overlay;
  }

  function onOverlayClick(event) {
    event.stopPropagation();
    const target = event.target;
    if (target === state.overlay) {
      closeWizard();
      return;
    }
    if (!target || typeof target.closest !== 'function') return;
    const actionEl = target.closest('[data-uu-setup-action]');
    if (!actionEl) return;
    event.preventDefault();
    if (actionEl.disabled) return;
    const action = actionEl.getAttribute('data-uu-setup-action') || '';
    void handleAction(action, actionEl).catch(function (error) {
      state.actionError = friendlyError(error);
      render();
    });
  }

  function onOverlayChange(event) {
    event.stopPropagation();
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (!target.matches('[data-uu-setup-wechat-thread]')) return;
    state.wechatThreadId = target.value || '';
    state.wechatPhase = 'idle';
    state.wechatError = '';
    state.wechatNotice = '';
    state.wechatTestedThread = '';
    render({ preserveScroll: true, focusToken: 'heading' });
  }

  function onOverlayKeydown(event) {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      closeWizard();
      return;
    }
    if (event.key === 'Tab') {
      const focusables = Array.from(
        state.overlay.querySelectorAll(
          'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(function (element) {
        return !element.hidden && element.getAttribute('aria-hidden') !== 'true';
      });
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !state.overlay.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !state.overlay.contains(active))) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
  }

  function clearAdvanceTimer() {
    if (state.advanceTimer) {
      clearTimeout(state.advanceTimer);
      state.advanceTimer = null;
    }
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(function () {
      void pollStatus();
    }, POLL_MS);
  }

  function maybeAutoAdvance(status, previous) {
    if (!state.open || state.step !== 2 || !status || !status.uuSessionActive) return;
    if (previous && previous.uuSessionActive) return;
    if (state.advanceTimer) return;
    state.advanceTimer = setTimeout(function () {
      state.advanceTimer = null;
      if (state.open && state.step === 2 && state.status && state.status.uuSessionActive) {
        state.step = 3;
        render({ focusToken: 'heading' });
      }
    }, 900);
  }

  async function pollStatus() {
    if (!state.open || state.pollInFlight || state.busy || state.saveBusy) return;
    if (state.step === 3) {
      if (wechatView() !== 'form' || state.wechatPhase !== 'idle') return;
    } else if (state.step !== 1 && state.step !== 2) {
      return;
    }
    state.pollInFlight = true;
    try {
      const status = await pluginRpc('onboarding-status', {});
      if (!state.open) return;
      const previous = state.status;
      const changed = JSON.stringify(status) !== JSON.stringify(previous);
      state.status = status;
      syncWechatThreadSelection(status);
      state.statusError = '';
      if (changed) {
        render({ preserveScroll: true });
        maybeAutoAdvance(status, previous);
      }
    } catch (error) {
      if (!state.open) return;
      const message = friendlyError(error);
      if (state.statusError !== message) {
        state.statusError = message;
        render({ preserveScroll: true });
      }
    } finally {
      state.pollInFlight = false;
    }
  }

  async function fetchStatus(options) {
    const opts = options || {};
    const status = await pluginRpc('onboarding-status', { force: Boolean(opts.force) });
    if (!status || typeof status !== 'object') throw new Error('Clowder 没有返回设置状态');
    return status;
  }

  async function openWizard(options) {
    if (state.open) return;
    const opts = options || {};
    state.open = true;
    state.session += 1;
    const session = state.session;
    state.step = opts.step >= 1 && opts.step <= 3 ? Number(opts.step) : 0;
    state.status = null;
    state.statusLoading = true;
    state.statusError = '';
    state.actionError = '';
    state.busy = '';
    state.wechatThreadId = '';
    state.wechatPhase = 'idle';
    state.wechatError = '';
    state.wechatNotice = '';
    state.wechatTestedThread = '';
    state.wechatFormForced = false;
    state.reviewing = false;
    state.testNotice = '';
    state.testError = '';
    state.saveBusy = false;
    state.pollInFlight = false;
    state.lastFocus = document.activeElement;
    if (opts.manual) {
      state.autoDone = true;
      if (state.autoTimer) {
        clearTimeout(state.autoTimer);
        state.autoTimer = null;
      }
    }
    stopPolling();
    clearAdvanceTimer();
    ensureOverlay();
    document.documentElement.setAttribute('data-uu-setup-open', '1');
    render({ focusToken: 'close' });
    try {
      const status = await fetchStatus({ force: true });
      if (session !== state.session || !state.open) return;
      state.status = status;
      syncWechatThreadSelection(status);
      state.statusLoading = false;
      state.statusError = '';
      if (state.step === 0) {
        state.step = status.currentStep >= 1 && status.currentStep <= 3 ? Number(status.currentStep) : 1;
      }
      render();
      startPolling();
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.statusLoading = false;
      state.statusError = friendlyError(error);
      render();
    }
  }

  function closeWizard() {
    if (!state.open) return;
    state.session += 1;
    state.open = false;
    stopPolling();
    clearAdvanceTimer();
    if (state.autoTimer) {
      clearTimeout(state.autoTimer);
      state.autoTimer = null;
    }
    state.autoDone = true;
    const allComplete = Boolean(state.status && state.status.allComplete);
    writeSetupRecord({
      autoShown: true,
      ...(allComplete ? { completedAt: Date.now() } : { dismissedAt: Date.now() }),
    });
    const previousFocus = state.lastFocus;
    state.lastFocus = null;
    if (state.overlay) {
      state.overlay.remove();
      state.overlay = null;
    }
    document.documentElement.removeAttribute('data-uu-setup-open');
    if (previousFocus && typeof previousFocus.focus === 'function' && previousFocus.isConnected) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        /* previous element may have been replaced */
      }
    }
  }

  async function handleRefreshStatus() {
    if (state.busy || state.statusLoading) return;
    state.busy = 'refresh';
    state.actionError = '';
    render();
    const session = state.session;
    const previous = state.status;
    try {
      const status = await fetchStatus({ force: true });
      if (session !== state.session || !state.open) return;
      state.status = status;
      syncWechatThreadSelection(status);
      state.busy = '';
      state.statusError = '';
      state.statusLoading = false;
      if (!state.pollTimer) startPolling();
      render();
      maybeAutoAdvance(status, previous);
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.busy = '';
      state.actionError = friendlyError(error);
      render();
    }
  }

  async function handleLaunchUu() {
    if (state.busy) return;
    state.busy = 'launch';
    state.actionError = '';
    render();
    const session = state.session;
    try {
      await pluginRpc('onboarding-launch-uu', {});
      if (session !== state.session || !state.open) return;
      state.busy = '';
      state.actionError = '';
      render();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await delay(1200);
        if (session !== state.session || !state.open) return;
        try {
          const status = await fetchStatus({ force: attempt === 0 });
          if (session !== state.session || !state.open) return;
          state.status = status;
          syncWechatThreadSelection(status);
          state.statusError = '';
          render();
          if (status.uuRunning) break;
        } catch {
          /* the next attempt or the regular status poll can recover */
        }
      }
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.busy = '';
      state.actionError = friendlyError(error);
      render();
    }
  }

  async function handleSendWechatTest() {
    if (state.wechatPhase === 'sending' || state.saveBusy) return;
    const personal = state.status && state.status.wechatPersonal;
    const threadId = selectedWechatThreadId(personal);
    if (!personal || personal.ready !== true || !threadId) {
      state.wechatPhase = 'idle';
      state.wechatError = '请先启用 WeChat Personal Connector 并绑定微信会话。';
      render({ focusToken: 'heading' });
      return;
    }
    state.wechatThreadId = threadId;
    state.wechatPhase = 'sending';
    state.wechatError = '';
    state.wechatNotice = '';
    render({ focusToken: 'action:send-wechat-test:' });
    const session = state.session;
    try {
      const result = await pluginRpc('onboarding-test-wechat-personal', { threadId });
      if (session !== state.session || !state.open) return;
      state.wechatTestedThread = threadId;
      state.wechatPhase = 'sent';
      state.wechatNotice =
        (result && typeof result.message === 'string' && result.message) ||
        '测试提醒已提交到微信个人连接器会话。请在微信里确认是否收到，收到后再开启提醒。';
      render({ focusToken: 'action:confirm-wechat:' });
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.wechatPhase = 'idle';
      state.wechatError = friendlyError(error);
      render({ focusToken: 'heading' });
    }
  }

  function optimisticWechatStatus(previous) {
    const base = previous || {};
    const personal = base.wechatPersonal
      ? { ...base.wechatPersonal, selectedThreadId: state.wechatThreadId, ready: true }
      : null;
    const steps = { ...(base.steps || {}), wechat: true };
    const allComplete = Boolean(base.uuRunning && base.uuSessionActive);
    return {
      ...base,
      pushConfigured: true,
      wechatConfigured: true,
      pushChannel: 'wechat-personal',
      pushChannelLabel: '微信个人连接器',
      wechatPersonal: personal,
      steps,
      allComplete,
      currentStep: 3,
    };
  }

  async function waitForWechatStatus(session, attempts) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await delay(700);
      if (session !== state.session || !state.open) return null;
      try {
        const status = await pluginRpc('onboarding-status', {});
        if (!status || typeof status !== 'object') continue;
        if (status.pushConfigured && status.pushChannel === 'wechat-personal') return status;
      } catch {
        /* the restarted runtime may take a moment to answer */
      }
    }
    return null;
  }

  async function handleConfirmWechat() {
    if (state.saveBusy) return;
    const personal = state.status && state.status.wechatPersonal;
    const threadId = selectedWechatThreadId(personal);
    if (state.wechatPhase !== 'sent' || !threadId || threadId !== state.wechatTestedThread) {
      state.wechatPhase = 'idle';
      state.wechatError = '请先发送一条测试提醒，并在微信收到后确认。';
      render({ focusToken: 'heading' });
      return;
    }
    state.wechatThreadId = threadId;
    state.saveBusy = true;
    state.wechatError = '';
    state.reviewing = true;
    render({ focusToken: 'action:confirm-wechat:' });
    const session = state.session;
    try {
      let lastError = null;
      let saved = false;
      for (let attempt = 0; attempt < 2 && !saved; attempt += 1) {
        try {
          const detail = await requestHost(PLUGIN_PATH, { method: 'GET' });
          const plugin = detail && detail.plugin ? detail.plugin : null;
          const expectedRevision =
            plugin && Number.isInteger(plugin.lifecycleRevision) ? plugin.lifecycleRevision : null;
          if (!Number.isInteger(expectedRevision)) {
            throw new Error('无法读取插件版本状态，请刷新后重试');
          }
          await requestHost(CONFIG_PATH, {
            method: 'POST',
            body: {
              expectedRevision,
              updates: [
                { key: 'pushChannel', value: 'wechat-personal' },
                { key: 'wechatThread', value: threadId },
              ],
            },
          });
          saved = true;
        } catch (error) {
          lastError = error;
          if (error && error.status === 409 && attempt === 0) {
            await delay(300);
            continue;
          }
          break;
        }
      }
      if (!saved) throw lastError || new Error('保存微信通知配置失败');
      if (session !== state.session || !state.open) return;
      state.saveBusy = false;
      state.wechatPhase = 'saved';
      state.wechatNotice = '微信提醒已开启。';
      state.wechatTestedThread = '';
      state.wechatFormForced = false;
      state.reviewing = false;
      state.status = optimisticWechatStatus(state.status);
      render({ focusToken: 'heading' });
      const latest = await waitForWechatStatus(session, 8);
      if (session !== state.session || !state.open) return;
      if (latest) state.status = latest;
      syncWechatThreadSelection(state.status);
      writeSetupRecord({
        autoShown: true,
        notificationsAt: Date.now(),
        ...(state.status && state.status.allComplete ? { completedAt: Date.now() } : {}),
      });
      render({ focusToken: 'heading' });
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.saveBusy = false;
      state.wechatPhase = 'sent';
      state.wechatError = friendlyError(error);
      if (/无法读取插件版本状态/.test(state.wechatError)) {
        state.wechatError = '保存失败：' + state.wechatError;
      }
      render({ focusToken: 'action:confirm-wechat:' });
    }
  }

  async function handleSendCurrentTest() {
    if (state.busy) return;
    state.busy = 'push-test';
    state.testError = '';
    state.testNotice = '';
    state.wechatNotice = '';
    render();
    const session = state.session;
    try {
      const result = await pluginRpc('onboarding-test-current', {});
      if (session !== state.session || !state.open) return;
      state.busy = '';
      state.testNotice =
        (result && typeof result.message === 'string' && result.message) || '测试通知已发送，请查看通知。';
      render({ focusToken: 'heading' });
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.busy = '';
      state.testError = friendlyError(error);
      render({ focusToken: 'heading' });
    }
  }

  function openWechatForm() {
    state.wechatFormForced = true;
    state.reviewing = true;
    state.wechatPhase = 'idle';
    state.wechatError = '';
    state.wechatNotice = '';
    state.wechatTestedThread = '';
    state.wechatThreadId = '';
    state.testNotice = '';
    state.testError = '';
    syncWechatThreadSelection(state.status);
    render({ focusToken: 'heading' });
  }

  function cancelWechatForm() {
    state.wechatFormForced = false;
    state.wechatPhase = 'idle';
    state.wechatError = '';
    state.wechatNotice = '';
    state.wechatTestedThread = '';
    state.reviewing = !(state.status && state.status.allComplete);
    render({ focusToken: 'heading' });
  }

  async function handleAction(action, element) {
    if (action === 'close') {
      closeWizard();
      return;
    }
    if (action === 'goto') {
      const step = Number(element.getAttribute('data-step'));
      if (Number.isInteger(step) && step >= 1 && step <= 3) {
        state.step = step;
        if (state.status && state.status.allComplete) state.reviewing = true;
        render({ focusToken: 'heading' });
      }
      return;
    }
    if (action === 'next') {
      if (state.step < 3) {
        state.step += 1;
        if (state.status && state.status.allComplete) state.reviewing = true;
        render({ focusToken: 'heading' });
      }
      return;
    }
    if (action === 'prev') {
      if (state.step > 1) {
        state.step -= 1;
        if (state.status && state.status.allComplete) state.reviewing = true;
        render({ focusToken: 'heading' });
      }
      return;
    }
    if (action === 'refresh-status') {
      await handleRefreshStatus();
      return;
    }
    if (action === 'launch-uu') {
      await handleLaunchUu();
      return;
    }
    if (action === 'send-wechat-test' || action === 'resend-wechat-test') {
      await handleSendWechatTest();
      return;
    }
    if (action === 'confirm-wechat') {
      await handleConfirmWechat();
      return;
    }
    if (action === 'send-current-test') {
      await handleSendCurrentTest();
      return;
    }
    if (action === 'switch-wechat-form') {
      openWechatForm();
      return;
    }
    if (action === 'cancel-wechat-form') {
      cancelWechatForm();
      return;
    }
    if (action === 'review') {
      state.reviewing = true;
      state.step = 3;
      render({ focusToken: 'heading' });
      return;
    }
    if (action === 'finish' || action === 'skip-wechat') {
      closeWizard();
      return;
    }
  }

  function hasUuRailEntry() {
    return Boolean(
      document.querySelector('[data-entry="' + ROTATE_ENTRY + '"]') ||
        document.querySelector('[data-entry="' + GUIDE_ENTRY + '"]'),
    );
  }

  function scheduleAutoOpen(attempt) {
    if (state.autoDone || state.open) return;
    if (state.autoTimer) {
      clearTimeout(state.autoTimer);
      state.autoTimer = null;
    }
    const nextAttempt = attempt || 0;
    state.autoTimer = setTimeout(function () {
      state.autoTimer = null;
      void attemptAutoOpen(nextAttempt);
    }, 1200 + nextAttempt * 500);
  }

  async function attemptAutoOpen(attempt) {
    if (state.autoDone || state.open) return;
    const record = readSetupRecord();
    if (record.autoShown || record.completedAt || record.dismissedAt) {
      state.autoDone = true;
      return;
    }
    if (!hasUuRailEntry()) {
      if (attempt < 8) {
        state.autoAttempts = attempt + 1;
        scheduleAutoOpen(attempt + 1);
      } else {
        state.autoDone = true;
      }
      return;
    }
    try {
      const status = await fetchStatus({ force: false });
      if (state.autoDone || state.open) return;
      if (!status || status.pushConfigured || status.allComplete) {
        state.autoDone = true;
        writeSetupRecord({ autoShown: true });
        return;
      }
      state.autoDone = true;
      writeSetupRecord({ autoShown: true });
      await openWizard({
        step: status.currentStep >= 1 && status.currentStep <= 3 ? Number(status.currentStep) : 1,
        auto: true,
      });
    } catch {
      if (attempt < 7) {
        state.autoAttempts = attempt + 1;
        scheduleAutoOpen(attempt + 1);
      } else {
        state.autoDone = true;
      }
    }
  }

  function bindGuideEntry() {
    document.addEventListener(
      'click',
      function (event) {
        const target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        if (!target.closest('[data-entry="' + GUIDE_ENTRY + '"]')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        void openWizard({ manual: true });
      },
      true,
    );
  }

  function init() {
    bindGuideEntry();
    scheduleAutoOpen(0);
  }

  window.__CLOWDER_UU_SETUP__ = {
    open: function (options) {
      return openWizard(options || {});
    },
    close: closeWizard,
    refresh: function () {
      if (!state.open) return Promise.resolve();
      return handleRefreshStatus();
    },
    getState: function () {
      return {
        open: state.open,
        step: state.step,
        status: state.status,
        wechatThreadId: state.wechatThreadId,
        wechatPhase: state.wechatPhase,
        wechatError: state.wechatError,
      };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
