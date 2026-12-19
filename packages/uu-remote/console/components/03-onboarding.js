/* official.uu-remote — First-run guide: prepare UU on the PC, connect the phone, enable WeChat */
(function () {
  'use strict';

  const PLUGIN_ID = 'official.uu-remote';
  const GUIDE_ENTRY = 'plugin:official.uu-remote/uu-remote-guide';
  const ROTATE_ENTRY = 'plugin:official.uu-remote/uu-remote';
  const STORAGE_KEY = 'clowder.uuRemote.setup.v1';
  const PUSH_CHANNEL_SELECT_ID = 'pcf-official-uu-remote-pushChannel';
  const RPC_PATH = '/api/plugins/official.uu-remote/panel/rpc';
  const PLUGIN_PATH = '/api/plugin-manager/plugins/official.uu-remote';
  const WECHAT_CONNECTOR_SETTINGS_URL = '/#extItem-official.connector.weixin';
  const PAIRING_MAX_ATTEMPTS = 5;
  const POLL_MS = 2500;
  const UU_DOWNLOAD_URL = 'https://uuyc.163.com/download/';
  const UU_WINDOWS_DIRECT_URL = 'https://adl.netease.com/d/g/uuremote/c/gw?type=pc';
  const UU_ANDROID_URL = 'https://adl.netease.com/d/g/uuremote/c/gw?type=android';
  const UU_IOS_URL = 'https://apps.apple.com/cn/app/id1642306791';
  const QR_ANDROID = 'data:image/png;base64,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';
  const QR_IOS = 'data:image/png;base64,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';
  const STEP_TITLES = ['电脑准备', '手机连接', '微信提醒'];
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
    wechat: {
      overview: null,
      screen: 'loading',
      intent: 'onboard',
      selectedTarget: '',
      requestId: '',
      test: null,
      qrDataUrl: '',
      loginStatus: 'waiting',
      pairing: null,
      pairExpiredReason: '',
      pairClockTimer: null,
      draft: null,
      pendingTarget: '',
      pendingMode: 'on',
      pendingPrefs: null,
      notice: '',
      error: '',
      checkTitle: '',
      checkNote: '',
      busy: '',
      loading: false,
      seq: 0,
      pollSeq: 0,
      pollToken: 0,
      pollTimer: null,
      pollBusy: false,
      announce: '',
    },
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
    channelCheckSeq: 0,
    channelInputAt: 0,
    lastChannel: 'off',
    lastFocus: null,
  };

  const csrfByOrigin = new Map();
  let resolvedOrigin = null;

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function pairingRemainingText(pairing) {
    const expiresAt = Number(pairing && pairing.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) return '5 分钟内有效';
    const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    if (remaining <= 0) return '口令已过期';
    if (remaining < 60) return '还剩 ' + remaining + ' 秒';
    return '还剩 ' + Math.floor(remaining / 60) + ' 分 ' + String(remaining % 60).padStart(2, '0') + ' 秒';
  }

  function legacyCopyText(value) {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    let copied = false;
    try {
      area.select();
      copied = Boolean(document.execCommand && document.execCommand('copy'));
    } catch {
      copied = false;
    } finally {
      area.remove();
    }
    if (!copied) throw new Error('clipboard_unavailable');
  }

  function copyTextToClipboard(value) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        return Promise.resolve(navigator.clipboard.writeText(value)).catch(function () {
          legacyCopyText(value);
        });
      } catch {
        /* fall through to the legacy selection copy */
      }
    }
    try {
      legacyCopyText(value);
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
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

  function renderHeader() {
    const step = currentStep();
    const steps = (state.status && state.status.steps) || {};
    const tabs = STEP_TITLES.map(function (title, index) {
      const number = index + 1;
      const done = Boolean(
        steps[STEP_KEYS[index]] ||
          (index === 2 && state.wechat.overview && state.wechat.overview.ready === true),
      );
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
      '<p class="uu-setup-subtitle">用手机远程操作电脑，也可以用微信接收提醒。</p>' +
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

  const WECHAT_SCREEN_PASSIVE = ['loading', 'install', 'enable', 'waiting', 'update', 'login-intro', 'pair-intro', 'error'];
  const WECHAT_CHANNEL_NAMES = { ntfy: 'ntfy', wxpusher: 'WxPusher', wecom: '企业微信' };

  function wcNewRequestId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return 'uu-' + window.crypto.randomUUID();
    } catch {
      /* use the fallback below */
    }
    return 'uu-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
  }

  function wcTarget(overview, targetRef) {
    const targets = overview && Array.isArray(overview.targets) ? overview.targets : [];
    return targets.find(function (target) {
      return target && target.targetRef === targetRef;
    }) || null;
  }

  function wcIsCurrent(overview, targetRef) {
    return Boolean(overview && overview.ready && overview.binding && overview.binding.targetRef === targetRef);
  }

  function wcHeading(title, lead) {
    return (
      '<h3 class="uu-setup-heading" tabindex="-1">' +
      esc(title) +
      '</h3>' +
      (lead ? '<p class="uu-setup-lead">' + esc(lead) + '</p>' : '')
    );
  }

  function wcNotes() {
    const w = state.wechat;
    let html = '';
    if (w.error) html += note('bad', esc(w.error), null, ' data-uu-setup-wechat-error="1"');
    if (w.notice) html += note(w.screen === 'pending' ? 'warn' : 'ok', esc(w.notice));
    return html;
  }

  function wcOtherChannelNote(overview) {
    if (!overview || !overview.otherChannel) return '';
    const status = state.status || {};
    const name =
      (status.pushChannel === overview.otherChannel && status.pushChannelLabel) ||
      WECHAT_CHANNEL_NAMES[overview.otherChannel] ||
      overview.otherChannel;
    return note('', '当前还在使用 <strong>' + esc(name) + '</strong> 接收提醒。在下面的测试被确认之前，原来的通知方式保持不变。');
  }

  function wcDefaultScreen(overview, intent) {
    const o = overview || {};
    if (!o.known) return 'error';
    if (!o.installed) return 'install';
    if (!o.enabled) return 'enable';
    if (o.needsUpdate || o.capability === 'unsupported') return 'update';
    if (!o.running) return 'waiting';
    if (o.capability !== 'supported') return 'error';
    if (o.inUse && intent !== 'change') return o.ready ? 'active' : 'paused';
    if (!o.loggedIn) return 'login-intro';
    const targets = Array.isArray(o.targets) ? o.targets : [];
    if (targets.length === 0) return 'pair-intro';
    if (intent !== 'change' && targets.length === 1 && targets[0].available) {
      state.wechat.selectedTarget = targets[0].targetRef;
      return 'ready';
    }
    state.wechat.selectedTarget = '';
    return 'pair-intro';
  }

  function wcTimingLabel(timing) {
    return timing === 'always' ? '始终提醒' : '离开电脑时提醒';
  }

  function wcEventsLabel(preferences) {
    const labels = [];
    if (preferences && preferences.confirmations !== false) labels.push('需要确认');
    if (preferences && preferences.mentions !== false) labels.push('@ 我');
    if (preferences && preferences.done !== false) labels.push('长任务完成');
    return labels.length ? labels.join(' · ') : '未选择提醒事件';
  }

  function wcMessagePreview(test) {
    return (
      '<div class="uu-setup-wechat-message">' +
      '<div class="uu-setup-wechat-message-label">测试消息</div>' +
      '<strong>UU 远程</strong>' +
      '<p>这是一条测试提醒。<br>请回到 Clowder 确认是否收到。</p>' +
      '<div class="uu-setup-wechat-code">核对码：<b>' +
      esc(test && test.code ? test.code : '••••') +
      '</b></div>' +
      '</div>'
    );
  }

  function renderWechatScreen(screen) {
    const w = state.wechat;
    const overview = w.overview || {};
    const notes = wcNotes();
    if (screen === 'loading') {
      return (
        wcHeading('正在检查微信连接…', '') +
        '<div class="uu-setup-wechat-loading" aria-hidden="true"><span></span><span></span><span></span></div>'
      );
    }
    if (screen === 'install') {
      return (
        wcHeading('先安装微信连接器', '它负责连接微信并收发消息。按钮会直接打开它在插件设置里的详情页；安装并启用后回到这里即可，向导会保留你的进度。') +
        note('', '在插件详情中安装并启用 <strong>WeChat Personal Connector</strong>。回来后会自动重新检查；也可以点「安装好了，重新检查」。') +
        '<div class="uu-setup-actions">' +
        externalButton('打开微信连接器详情', WECHAT_CONNECTOR_SETTINGS_URL, { primary: true }) +
        button('安装好了，重新检查', 'wechat-refresh', { quiet: true }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'enable') {
      return (
        wcHeading('启用微信连接器', '已经安装好了。请在插件详情里启用 WeChat Personal Connector，然后回来继续；返回这一页会自动检查状态。') +
        '<div class="uu-setup-actions">' +
        externalButton('打开微信连接器详情', WECHAT_CONNECTOR_SETTINGS_URL, { primary: true }) +
        button('启用好了，重新检查', 'wechat-refresh', { quiet: true }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'waiting') {
      return (
        wcHeading('正在等待微信连接器就绪', '连接器正在启动。等它就绪后，这里会自动继续；也可以手动重新检查。') +
        '<div class="uu-setup-actions">' + button('重新检查', 'wechat-refresh', { primary: true }) + '</div>' +
        notes
      );
    }
    if (screen === 'update') {
      return (
        wcHeading('需要更新微信连接器', '当前版本还不能安全地确认接收微信。请先更新 WeChat Personal Connector，再回来继续。') +
        note('warn', '暂时没有兼容的新版本时，请稍后再试。也可以先使用其他通知方式。') +
        '<div class="uu-setup-actions">' +
        externalButton('打开微信连接器详情更新', WECHAT_CONNECTOR_SETTINGS_URL, { primary: true }) +
        button('更新好了，重新检查', 'wechat-refresh', { quiet: true }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'error') {
      return (
        wcHeading('暂时无法检查微信连接', overview.inspectionError || '没有读到微信连接状态。请确认连接器已安装并启用，稍后再试。') +
        note('warn', '在确认可用之前，不会把提醒发到不确定的地方。') +
        '<div class="uu-setup-actions">' + button('重新检查', 'wechat-refresh', { primary: true }) + '</div>' +
        notes
      );
    }
    if (screen === 'login-intro') {
      return (
        wcHeading('用微信扫码登录', '微信连接器需要登录一个微信连接，才能把提醒发给你。不会要求你的微信账号密码。') +
        note('', '只需现在这一个微信账号，不用准备第二个微信号。扫码并在手机上确认后，微信聊天列表里会出现一个机器人会话（通常叫「微信ClawBot」）；之后在它的私聊里发送绑定口令并确认测试提醒。') +
        '<div class="uu-setup-actions">' + button(w.busy ? '正在获取二维码…' : '用微信扫一扫', 'wechat-login-start', { primary: true, disabled: Boolean(w.busy) }) + '</div>' +
        notes
      );
    }
    if (screen === 'qr') {
      return (
        wcHeading('用微信扫一扫', '扫码后，请在手机上确认登录。登录完成后会自动继续。') +
        '<div class="uu-setup-wechat-qr"><img alt="微信登录二维码" src="' + esc(w.qrDataUrl) + '"></div>' +
        note('', w.loginStatus === 'scanned' ? '已扫码，请在手机上确认登录。' : '正在等待扫码…') +
        '<div class="uu-setup-actions">' +
        button('换一张二维码', 'wechat-login-start', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'qr-expired') {
      return (
        wcHeading('二维码已过期', '为了安全，旧二维码已经不能登录。刷新后会显示一张新的二维码。') +
        '<div class="uu-setup-actions">' + button('刷新二维码', 'wechat-login-start', { primary: true, disabled: Boolean(w.busy) }) + '</div>' +
        notes
      );
    }
    if (screen === 'pair-intro') {
      const multiple = Boolean(overview.targets && overview.targets.length > 1);
      return (
        wcHeading('告诉猫猫发到哪里',
          (multiple ? '有多个微信私聊可选。' : '只需现在这一个微信账号，不用准备第二个微信号。') +
          '打开刚才扫码后微信聊天列表里新出现的机器人会话（通常叫「微信ClawBot」），在私聊里发送一次性绑定口令；只支持私聊，不要发到群聊。') +
        note('', '为了保证不会发错人，需要你在自己的微信私聊里发送一个一次性绑定口令。这条口令只用于配对，不会唤醒猫猫。') +
        '<div class="uu-setup-actions">' + button('获取绑定口令', 'wechat-pair-start', { primary: true, disabled: Boolean(w.busy) }) + '</div>' +
        (w.intent === 'change' ? button('取消更换', 'wechat-cancel-change', { quiet: true }) : '') +
        notes
      );
    }
    if (screen === 'pairing') {
      const pairing = w.pairing || {};
      const code = pairing.code || '••••••';
      return (
        wcHeading('在微信私聊里发送口令', '请在刚才那个「微信ClawBot」私聊里发送下面这条消息；不要发到群聊。不用加其他联系人，也不用准备第二个微信号。发送后这里会自动继续。') +
        '<div class="uu-setup-wechat-pairing" role="group" aria-label="绑定口令">绑定 <strong>' + esc(code) + '</strong></div>' +
        note('', '只会接受你在这个微信里发送的这一次配对，不会把普通聊天当作接收对象。') +
        note('', '口令有效期：<strong data-uu-setup-pair-clock>' + esc(pairingRemainingText(pairing)) + '</strong>。过期或连续输错 ' + PAIRING_MAX_ATTEMPTS + ' 次后需要重新获取。') +
        '<div class="uu-setup-actions">' +
        button('复制「绑定 ' + code + '」', 'wechat-copy-pairing', { primary: true, disabled: Boolean(w.busy) }) +
        button('换一个新口令', 'wechat-pair-start', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'pair-expired') {
      const tooMany = w.pairExpiredReason === 'too_many_attempts';
      return (
        wcHeading(tooMany ? '口令错误次数过多' : '口令已过期', tooMany
          ? '同一个口令连续输错 ' + PAIRING_MAX_ATTEMPTS + ' 次后会作废。请重新获取一个新口令，再到「微信ClawBot」私聊里发送一次。'
          : '绑定口令失效了。重新获取一个新口令，再到「微信ClawBot」私聊里发送一次即可。') +
        '<div class="uu-setup-actions">' + button('重新获取口令', 'wechat-pair-start', { primary: true, disabled: Boolean(w.busy) }) + '</div>' +
        notes
      );
    }
    if (screen === 'ready') {
      const target = wcTarget(overview, w.selectedTarget);
      const current = wcIsCurrent(overview, w.selectedTarget);
      if (!target) {
        return renderWechatScreen('pair-intro');
      }
      const sending = w.busy === 'sending';
      return (
        wcHeading(current ? '测试这条微信提醒' : '已找到你的微信', '先发一条测试提醒。确认收到后，再开启自动提醒。') +
        wcOtherChannelNote(overview) +
        '<div class="uu-setup-card-panel"><div class="uu-setup-wechat-target"><strong>' +
        esc(target.label) +
        '</strong><small>微信私聊</small></div>' +
        (target.available ? '' : note('warn', '这个微信暂时不可用。请用这个微信给连接器发一条私聊，然后重新检查。')) +
        '</div>' +
        '<div class="uu-setup-actions">' +
        button(sending ? '正在发送测试…' : '发送测试提醒', 'wechat-send-test', { primary: true, disabled: sending || !target.available }) +
        '</div>' +
        '<div class="uu-setup-wechat-links">' +
        (overview.inUse && overview.ready && target.targetRef !== overview.binding.targetRef
          ? button('取消更换', 'wechat-cancel-change', { quiet: true, disabled: sending })
          : '') +
        button(target.targetRef === overview.binding.targetRef ? '换一个微信' : '更换微信', 'wechat-change', { quiet: true, disabled: sending }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'sent') {
      const test = w.test || {};
      const current = wcIsCurrent(overview, test.targetRef);
      const replacing = overview.inUse && overview.ready && !current;
      const busy = Boolean(w.busy);
      const unknown = test.state === 'unknown';
      return (
        wcHeading('微信里收到这条消息了吗？', '已向 ' + (test.targetLabel || '这个微信') + ' 提交测试，请核对消息末尾的数字。') +
        wcMessagePreview(test) +
        (unknown
          ? note('warn', '微信服务没有返回确认，消息可能已经送达。只有你真的看到了这条消息，才点下面确认。')
          : '') +
        '<div class="uu-setup-actions">' +
        button(
          w.busy === 'confirming'
            ? '正在确认…'
            : current
              ? '收到了'
              : replacing
                ? '收到了，换成这个微信'
                : '收到了，开启提醒',
          'wechat-test-received',
          { primary: true, disabled: busy },
        ) +
        '</div>' +
        '<div class="uu-setup-wechat-links">' +
        button('没收到，帮我检查', 'wechat-check', { quiet: true, disabled: busy }) +
        button('重新发送', 'wechat-resend-test', { quiet: true, disabled: busy }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'check') {
      return (
        wcHeading(w.checkTitle || '帮你检查这条测试', w.checkNote || '') +
        '<div class="uu-setup-actions">' +
        button('再发一条测试', 'wechat-resend-test', { primary: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        '<div class="uu-setup-wechat-links">' +
        button('返回刚才的核对', 'wechat-back-to-sent', { quiet: true, disabled: Boolean(w.busy) }) +
        button('更换微信', 'wechat-change', { quiet: true, disabled: Boolean(w.busy) }) +
        button('重新检查连接', 'wechat-refresh', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'retry-send') {
      return (
        wcHeading('暂时无法确认测试是否发出', '刚才的网络请求没有得到结果。检查发送结果不会把同一条测试重复发出。') +
        '<div class="uu-setup-actions">' +
        button(w.busy ? '正在检查…' : '检查测试结果', 'wechat-send-retry', { primary: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        '<div class="uu-setup-wechat-links">' +
        button('换一个微信', 'wechat-change', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'pending') {
      return (
        wcHeading('还在确认是否保存成功', '保存请求已经提交，正在核对实际设置。不用再发测试消息，也不用重复点击。') +
        note('', '只有读到新的设置后才会显示成功。如果设置没有变化，原来的提醒方式不会被当作已经更换。') +
        '<div class="uu-setup-actions">' +
        button(w.busy ? '正在检查保存结果…' : '重新检查保存结果', 'wechat-recheck-save', { primary: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        '<div class="uu-setup-wechat-links">' +
        button('刷新当前设置', 'wechat-refresh', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'active') {
      const preferences = overview.preferences || {};
      const busy = Boolean(w.busy);
      return (
        wcHeading('微信提醒已开启', '接收微信：' + (overview.binding.label || '微信私聊')) +
        note('', '自动提醒按下面设置发送。屏幕亮着且已解锁时默认不打扰；手动测试不受影响。') +
        '<div class="uu-setup-card-panel uu-setup-wechat-summary">' +
        '<div class="uu-setup-wechat-summary-row"><span>什么时候提醒</span><strong>' + esc(wcTimingLabel(preferences.timing)) + '</strong></div>' +
        '<div class="uu-setup-wechat-summary-row"><span>提醒哪些事</span><strong>' + esc(wcEventsLabel(preferences)) + '</strong></div>' +
        '</div>' +
        (overview.timingKnown === false
          ? note('warn', '暂时无法检测屏幕是否锁定，自动提醒会按「始终提醒」发送。修复后会自动恢复按屏幕状态判断。')
          : '') +
        '<div class="uu-setup-actions">' +
        button('调整提醒设置', 'wechat-manage-prefs', { primary: true, disabled: busy }) +
        '</div>' +
        '<div class="uu-setup-wechat-links">' +
        button('测试提醒', 'wechat-test-current', { quiet: true, disabled: busy }) +
        button('更换微信', 'wechat-change', { quiet: true, disabled: busy }) +
        button('关闭提醒', 'wechat-close', { quiet: true, disabled: busy }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'preferences') {
      const draft = w.draft || {};
      return (
        wcHeading('提醒设置', '测试提醒不受影响。') +
        '<div class="uu-setup-wechat-prefs">' +
        '<fieldset><legend class="uu-setup-label">什么时候提醒我？</legend>' +
        '<label class="uu-setup-wechat-pref"><input type="radio" name="uu-wechat-timing" data-uu-setup-wechat-timing value="leaving"' +
        (draft.timing !== 'always' ? ' checked' : '') +
        '><span><strong>离开电脑时提醒</strong><small>任一屏幕亮着且已解锁时，不自动打扰。</small></span></label>' +
        '<label class="uu-setup-wechat-pref"><input type="radio" name="uu-wechat-timing" data-uu-setup-wechat-timing value="always"' +
        (draft.timing === 'always' ? ' checked' : '') +
        '><span><strong>始终提醒</strong><small>电脑使用中也会发送自动提醒。</small></span></label>' +
        '</fieldset>' +
        '<fieldset><legend class="uu-setup-label">提醒哪些事？至少保留一项。</legend>' +
        '<label class="uu-setup-wechat-pref"><input type="checkbox" data-uu-setup-wechat-event="confirmations"' +
        (draft.confirmations !== false ? ' checked' : '') +
        '><span><strong>猫猫需要我确认</strong><small>待审批、需要回答的问题。</small></span></label>' +
        '<label class="uu-setup-wechat-pref"><input type="checkbox" data-uu-setup-wechat-event="mentions"' +
        (draft.mentions !== false ? ' checked' : '') +
        '><span><strong>猫猫 @ 我</strong></span></label>' +
        '<label class="uu-setup-wechat-pref"><input type="checkbox" data-uu-setup-wechat-event="done"' +
        (draft.done !== false ? ' checked' : '') +
        '><span><strong>长任务完成</strong><small>普通聊天不会触发。</small></span></label>' +
        '</fieldset></div>' +
        '<div class="uu-setup-actions">' +
        button(w.busy ? '正在保存…' : '保存设置', 'wechat-save-prefs', { primary: true, disabled: Boolean(w.busy) }) +
        button('取消', 'wechat-cancel-prefs', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'close-confirm') {
      return (
        wcHeading('关闭微信提醒？', '只停止带猫出门的自动提醒，不会退出微信，也不会断开手机远控。') +
        '<div class="uu-setup-actions">' +
        button(w.busy ? '正在关闭…' : '确认关闭', 'wechat-close-confirm', { primary: true, disabled: Boolean(w.busy) }) +
        button('取消', 'wechat-close-cancel', { quiet: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        notes
      );
    }
    if (screen === 'paused') {
      const binding = overview.binding || {};
      const reason = binding.reason || 'temporarily_unavailable';
      const loginReason = reason === 'needs_login';
      const temporary = reason === 'temporarily_unavailable' || reason === 'connector_stopped';
      return (
        wcHeading('微信提醒已暂停', binding.message || '原来的提醒设置暂时不能使用。') +
        '<div class="uu-setup-card-panel"><div class="uu-setup-wechat-target"><strong>' +
        esc(binding.label || '原来的接收微信') +
        '</strong><small>暂停期间不会自动发提醒</small></div></div>' +
        note('warn', '不会自动改发到其他微信。重新确认接收对象并测试后，才会恢复。') +
        '<div class="uu-setup-actions">' +
        button(loginReason ? '重新扫码登录' : temporary ? '重新检查' : '重新选择微信', loginReason ? 'wechat-login-intro' : temporary ? 'wechat-refresh' : 'wechat-change', { primary: true, disabled: Boolean(w.busy) }) +
        '</div>' +
        (temporary ? '' : '<div class="uu-setup-wechat-links">' + button('更换微信', 'wechat-change', { quiet: true, disabled: Boolean(w.busy) }) + '</div>') +
        '<div class="uu-setup-wechat-links">' + button('关闭提醒', 'wechat-close', { quiet: true, disabled: Boolean(w.busy) }) + '</div>' +
        notes
      );
    }
    return renderWechatScreen('loading');
  }

  function renderStepThree() {
    return '<div class="uu-setup-wechat">' + renderWechatScreen(state.wechat.screen) + '<div class="uu-setup-live" role="status" aria-live="polite">' + esc(state.wechat.announce) + '</div></div>';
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
            ? '已检测到手机连接，下一步可以查看微信提醒。'
            : '已检测到手机连接，下一步设置微信提醒。'
          : '手机还没连接也可以先设置微信提醒。') +
        '</span>' +
        '<div class="uu-setup-foot-actions">' +
        button('上一步', 'prev', { quiet: true }) +
        button('下一步：微信提醒', 'next', { primary: true }) +
        '</div></div>'
      );
    }
    const overview = state.wechat.overview;
    const active = state.wechat.screen === 'active' && overview && overview.ready;
    return (
      '<div class="uu-setup-foot">' +
      '<span class="uu-setup-foot-note">手机远控和微信提醒可单独使用。</span>' +
      '<div class="uu-setup-foot-actions">' +
      button('上一步', 'prev', { quiet: true }) +
      (active ? button('完成', 'finish', { primary: true }) : button('稍后设置', 'skip-wechat', { quiet: true })) +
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
      '<div class="uu-setup-card' +
      (step === 3 ? ' uu-setup-card--wechat' : '') +
      '" role="dialog" aria-modal="true" aria-labelledby="uu-setup-title" tabindex="-1">' +
      renderHeader() +
      '<div class="uu-setup-body"' +
      (step === 3 ? ' data-wechat="1"' : '') +
      '>' +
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
    const w = state.wechat;
    if (target.matches('[data-uu-setup-wechat-timing]') && w.draft) {
      w.draft.timing = target.value === 'always' ? 'always' : 'leaving';
      return;
    }
    const eventKey = target.getAttribute && target.getAttribute('data-uu-setup-wechat-event');
    if (eventKey && w.draft) {
      w.draft[eventKey] = Boolean(target.checked);
    }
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

  function stopWechatPoll() {
    const w = state.wechat;
    if (w.pollTimer) {
      clearInterval(w.pollTimer);
      w.pollTimer = null;
    }
    if (w.pairClockTimer) {
      clearInterval(w.pairClockTimer);
      w.pairClockTimer = null;
    }
    w.pollToken += 1;
    w.pollBusy = false;
  }

  function updatePairingCountdown() {
    const w = state.wechat;
    if (!state.open || w.screen !== 'pairing' || !state.overlay) return;
    const clock = state.overlay.querySelector('[data-uu-setup-pair-clock]');
    if (clock) clock.textContent = pairingRemainingText(w.pairing);
  }

  function resetWechatUi() {
    stopWechatPoll();
    const w = state.wechat;
    w.seq += 1;
    w.overview = null;
    w.screen = 'loading';
    w.intent = 'onboard';
    w.selectedTarget = '';
    w.requestId = '';
    w.test = null;
    w.qrDataUrl = '';
    w.loginStatus = 'waiting';
    w.pairing = null;
    w.pairExpiredReason = '';
    w.draft = null;
    w.pendingTarget = '';
    w.pendingMode = 'on';
    w.pendingPrefs = null;
    w.notice = '';
    w.error = '';
    w.checkTitle = '';
    w.checkNote = '';
    w.busy = '';
    w.loading = false;
    w.announce = '';
  }

  async function loadWechat(options) {
    const opts = options || {};
    const w = state.wechat;
    const seq = ++w.seq;
    if (opts.resetScreen) {
      w.screen = 'loading';
      w.error = '';
      w.notice = '';
      w.selectedTarget = '';
      w.test = null;
      w.requestId = '';
      w.checkTitle = '';
      w.checkNote = '';
    }
    if (opts.showLoading !== false) {
      w.loading = true;
      render({ preserveScroll: true });
    }
    try {
      const overview = await pluginRpc('onboarding-wechat-inspect', {});
      if (seq !== w.seq || !state.open) return null;
      w.overview = overview || {};
      w.loading = false;
      w.error = '';
      if (opts.resetScreen) {
        w.screen = wcDefaultScreen(w.overview, w.intent);
      } else if (w.screen === 'active' && !w.overview.ready) {
        w.screen = wcDefaultScreen(w.overview, w.intent);
      } else if (WECHAT_SCREEN_PASSIVE.indexOf(w.screen) !== -1 || w.screen === 'paused') {
        const next = wcDefaultScreen(w.overview, w.intent);
        if (next !== w.screen) w.screen = next;
      }
      if (w.screen === 'ready') {
        const selected = wcTarget(w.overview, w.selectedTarget);
        if (!selected) w.screen = wcDefaultScreen(w.overview, w.intent);
      }
      render({ preserveScroll: true });
      return w.overview;
    } catch (error) {
      if (seq !== w.seq || !state.open) return null;
      w.loading = false;
      w.error = friendlyError(error);
      if (opts.resetScreen) w.screen = 'error';
      render({ preserveScroll: true });
      return null;
    }
  }

  function enterWechatStep() {
    stopWechatPoll();
    const w = state.wechat;
    w.seq += 1;
    w.intent = state.status && state.status.pushChannel === 'wechat-personal' ? 'manage' : 'onboard';
    w.overview =
      state.status && state.status.wechatPersonal && typeof state.status.wechatPersonal === 'object'
        ? state.status.wechatPersonal
        : null;
    w.screen = 'loading';
    w.selectedTarget = '';
    w.requestId = '';
    w.test = null;
    w.qrDataUrl = '';
    w.loginStatus = 'waiting';
    w.pairing = null;
    w.draft = null;
    w.pendingTarget = '';
    w.pendingMode = 'on';
    w.pendingPrefs = null;
    w.notice = '';
    w.error = '';
    w.checkTitle = '';
    w.checkNote = '';
    w.busy = '';
    w.loading = true;
    w.announce = '';
    render({ focusToken: 'heading' });
    void loadWechat({ resetScreen: true, showLoading: true });
  }

  async function finishWechatLogin() {
    stopWechatPoll();
    const w = state.wechat;
    const seq = ++w.seq;
    w.busy = 'login-finish';
    w.loading = true;
    w.screen = 'loading';
    w.error = '';
    w.announce = '微信登录成功，正在继续…';
    render({ preserveScroll: true });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt > 0) await delay(450);
      if (seq !== w.seq || !state.open) return;
      try {
        const overview = await pluginRpc('onboarding-wechat-inspect', {});
        if (seq !== w.seq || !state.open) return;
        if (overview && overview.loggedIn) {
          w.overview = overview;
          w.busy = '';
          w.loading = false;
          w.intent = 'onboard';
          w.screen = wcDefaultScreen(overview, 'onboard');
          w.announce = '微信登录成功';
          render({ focusToken: 'heading' });
          return;
        }
      } catch {
        /* the next attempt can recover after the connector reloads */
      }
    }
    w.busy = '';
    w.loading = false;
    w.screen = 'error';
    w.error = '微信登录已完成，但暂时没有读到连接状态。请重新检查。';
    render({ focusToken: 'heading' });
  }

  async function pollWechatLogin(token) {
    const w = state.wechat;
    if (!state.open || w.screen !== 'qr' || w.pollBusy || token !== w.pollToken) return;
    w.pollBusy = true;
    try {
      const result = await pluginRpc('onboarding-wechat-login-poll', {});
      if (!state.open || token !== w.pollToken || w.screen !== 'qr') return;
      if (result && result.state === 'confirmed') {
        await finishWechatLogin();
      } else if (result && result.state === 'expired') {
        stopWechatPoll();
        w.screen = 'qr-expired';
        w.announce = '二维码已过期，请刷新二维码。';
        render({ focusToken: 'heading' });
      } else if (result && result.state === 'failed') {
        stopWechatPoll();
        w.error = result.message || '暂时无法完成微信登录，请刷新二维码重试。';
        render({ preserveScroll: true });
      } else if (result && result.state !== w.loginStatus) {
        w.loginStatus = result.state;
        if (result.state === 'scanned') w.announce = '已扫码，请在手机上确认登录。';
        render({ preserveScroll: true });
      }
    } catch (error) {
      if (state.open && token === w.pollToken && w.screen === 'qr') {
        w.error = '暂时无法确认扫码状态，请稍后重试。';
        render({ preserveScroll: true });
      }
    } finally {
      w.pollBusy = false;
    }
  }

  function startWechatLoginPoll() {
    stopWechatPoll();
    const token = state.wechat.pollToken;
    state.wechat.pollTimer = setInterval(function () {
      void pollWechatLogin(token);
    }, 2000);
  }

  async function pollWechatPairing(token) {
    const w = state.wechat;
    if (!state.open || w.screen !== 'pairing' || !w.pairing || w.pollBusy || token !== w.pollToken) return;
    w.pollBusy = true;
    try {
      const result = await pluginRpc('onboarding-wechat-pair-poll', { pairingId: w.pairing.pairingId });
      if (!state.open || token !== w.pollToken || w.screen !== 'pairing') return;
      if (result && result.state === 'paired' && result.targetRef) {
        stopWechatPoll();
        w.selectedTarget = result.targetRef;
        w.pairExpiredReason = '';
        w.test = null;
        w.requestId = '';
        w.error = '';
        w.notice = '';
        const pairedOverview = await loadWechat({ resetScreen: false });
        if (!state.open || w.screen !== 'pairing' || !pairedOverview || !wcTarget(pairedOverview, result.targetRef)) {
          if (state.open && w.screen === 'pairing' && !w.loading) {
            w.screen = 'pair-expired';
            render({ focusToken: 'heading' });
          }
          return;
        }
        w.selectedTarget = result.targetRef;
        w.screen = 'ready';
        w.announce = '已找到你的微信，可以发送测试提醒。';
        render({ focusToken: 'heading' });
      } else if (result && result.state === 'expired') {
        stopWechatPoll();
        w.error = '';
        w.notice = '';
        w.pairExpiredReason = result.reason === 'too_many_attempts' ? 'too_many_attempts' : 'expired';
        w.screen = 'pair-expired';
        w.announce = w.pairExpiredReason === 'too_many_attempts' ? '口令错误次数过多，请重新获取。' : '绑定口令已过期。';
        render({ focusToken: 'heading' });
      } else if (result && result.state === 'waiting' && w.pairing) {
        const remaining = Number(result.attemptsRemaining);
        if (Number.isInteger(remaining)) {
          const before = Number.isInteger(w.pairing.attemptsRemaining)
            ? w.pairing.attemptsRemaining
            : PAIRING_MAX_ATTEMPTS;
          w.pairing.attemptsRemaining = remaining;
          if (remaining < before && remaining > 0) {
            w.error = '还没有配对成功。请确认在「微信ClawBot」私聊里发送了完整的「绑定 ' + w.pairing.code +
              '」；还可以再试 ' + remaining + ' 次。';
            w.notice = '';
            render({ preserveScroll: true });
          }
        }
      }
    } catch (error) {
      if (state.open && token === w.pollToken && w.screen === 'pairing') {
        w.error = '暂时无法确认绑定状态，请稍后重试。';
        render({ preserveScroll: true });
      }
    } finally {
      w.pollBusy = false;
    }
  }

  function startWechatPairingPoll() {
    stopWechatPoll();
    const token = state.wechat.pollToken;
    state.wechat.pollTimer = setInterval(function () {
      void pollWechatPairing(token);
    }, 2000);
    state.wechat.pairClockTimer = setInterval(updatePairingCountdown, 1000);
  }

  function maybeAutoAdvance(status, previous) {
    if (!state.open || state.step !== 2 || !status || !status.uuSessionActive) return;
    if (previous && previous.uuSessionActive) return;
    if (state.advanceTimer) return;
    state.advanceTimer = setTimeout(function () {
      state.advanceTimer = null;
      if (state.open && state.step === 2 && state.status && state.status.uuSessionActive) {
        state.step = 3;
        enterWechatStep();
      }
    }, 900);
  }

  async function pollStatus() {
    if (!state.open || state.pollInFlight || state.busy || state.saveBusy) return;
    if (state.step === 3) {
      const w = state.wechat;
      if (w.busy || w.loading) return;
      if (w.screen !== 'paused' && !WECHAT_SCREEN_PASSIVE.includes(w.screen)) return;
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
      state.lastChannel = normalizedPushChannel(status);
      state.statusError = '';
      if (changed) {
        if (state.step === 3) {
          const w = state.wechat;
          if (!w.busy && !w.loading && (w.screen === 'paused' || WECHAT_SCREEN_PASSIVE.includes(w.screen))) {
            await loadWechat({ resetScreen: false, showLoading: false });
          }
        } else {
          render({ preserveScroll: true });
        }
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
    resetWechatUi();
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
      state.statusLoading = false;
      state.statusError = '';
      if (state.step === 0) {
        state.step = status.currentStep >= 1 && status.currentStep <= 3 ? Number(status.currentStep) : 1;
      }
      startPolling();
      if (state.step === 3) {
        state.wechat.overview = status.wechatPersonal || null;
        enterWechatStep();
      } else {
        render();
      }
      state.lastChannel = normalizedPushChannel(status);
    } catch (error) {
      if (session !== state.session || !state.open) return;
      state.statusLoading = false;
      state.statusError = friendlyError(error);
      if (state.step === 3) {
        startPolling();
        state.wechat.screen = 'loading';
        state.wechat.error = '';
        void loadWechat({ resetScreen: true, showLoading: true });
      } else {
        render();
      }
    }
  }

  function closeWizard() {
    if (!state.open) return;
    state.session += 1;
    state.open = false;
    stopPolling();
    resetWechatUi();
    clearAdvanceTimer();
    if (state.autoTimer) {
      clearTimeout(state.autoTimer);
      state.autoTimer = null;
    }
    state.autoDone = true;
    const allComplete = Boolean(state.status && state.status.allComplete);
    const statusChannel =
      state.status && typeof state.status.pushChannel === 'string' ? state.status.pushChannel : '';
    writeSetupRecord({
      autoShown: true,
      lastChannel: statusChannel || state.lastChannel || 'off',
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
      state.lastChannel = normalizedPushChannel(status);
      state.busy = '';
      state.statusError = '';
      state.statusLoading = false;
      if (!state.pollTimer) startPolling();
      if (state.step === 3) {
        await handleWechatRefresh();
      } else {
        render();
      }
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

  function wcFriendlyError(error) {
    let message = friendlyError(error);
    if (/needs_login|登录已失效|重新扫码/.test(message)) return '微信登录已失效，请重新扫码。';
    if (/auth_changed|登录已变化/.test(message)) return '微信登录已变化，请重新选择接收微信并测试。';
    if (/target_missing|接收微信已失效/.test(message)) return '接收微信已失效，请重新选择。';
    if (/not_confirmed|尚未通过测试/.test(message)) return '接收微信还没有通过测试确认。';
    if (/temporarily_unavailable|暂时无法连接/.test(message)) return '暂时无法连接这个微信，请稍后重试。';
    if (/test_expired|test_invalid|测试已过期|测试已失效/.test(message)) return '这条测试已失效，请重新发送测试提醒。';
    if (/needs_update|not declared|版本过旧/.test(message)) return '微信连接器需要更新，请更新后再试。';
    if (/Action failed:/.test(message)) return '微信提醒操作没有完成，请稍后重试。';
    return message || '微信提醒操作没有完成，请稍后重试。';
  }

  function wcAmbiguousSaveError(error) {
    const status = Number(error && error.status ? error.status : 0);
    if (status >= 400 && status < 500) return false;
    if (status >= 500) return true;
    const message = String(error && error.message ? error.message : '');
    return /Failed to fetch|NetworkError|fetch failed|Load failed|无法连接本机 Clowder|timed out|timeout|超时|连接.*失败|未响应|socket|ECONN|没有返回/i.test(
      message,
    );
  }

  async function handleWechatRefresh() {
    const w = state.wechat;
    if (w.busy || w.loading) return;
    stopWechatPoll();
    w.loading = true;
    w.intent = 'onboard';
    w.error = '';
    w.notice = '';
    w.selectedTarget = '';
    w.test = null;
    w.requestId = '';
    w.draft = null;
    w.checkTitle = '';
    w.checkNote = '';
    w.screen = 'loading';
    render({ preserveScroll: true });
    return loadWechat({ resetScreen: true, showLoading: false });
  }

  async function reloadWechatConflict() {
    const fresh = await handleWechatRefresh();
    if (!fresh || !state.open || state.step !== 3 || state.wechat.overview !== fresh) return;
    state.wechat.error = '设置已在别处修改，本次操作没有保存。请核对当前设置。';
    render({ focusToken: 'heading' });
  }

  async function reloadWechatAfterConfirmFailure(message) {
    const fresh = await handleWechatRefresh();
    if (!fresh || !state.open || state.step !== 3 || state.wechat.overview !== fresh) return;
    state.wechat.error = message || '确认没有完成，请核对当前设置。';
    render({ focusToken: 'heading' });
  }

  async function handleWechatLoginStart() {
    const w = state.wechat;
    if (w.busy) return;
    stopWechatPoll();
    const seq = ++w.seq;
    w.busy = 'login';
    w.error = '';
    w.notice = '';
    w.qrDataUrl = '';
    w.loginStatus = 'waiting';
    w.screen = 'loading';
    w.loading = true;
    render({ preserveScroll: true });
    try {
      const result = await pluginRpc('onboarding-wechat-login-start', {});
      if (seq !== w.seq || !state.open) return;
      w.qrDataUrl = result && typeof result.qrDataUrl === 'string' ? result.qrDataUrl : '';
      if (!w.qrDataUrl) throw new Error('没有获取到登录二维码，请稍后重试。');
      w.loginStatus = 'waiting';
      w.screen = 'qr';
      w.busy = '';
      w.loading = false;
      w.announce = '请用微信扫描二维码，并在手机上确认登录。';
      render({ focusToken: 'heading' });
      startWechatLoginPoll();
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      w.loading = false;
      w.screen = 'login-intro';
      w.error = wcFriendlyError(error);
      render({ focusToken: 'heading' });
    }
  }

  async function handleWechatPairStart() {
    const w = state.wechat;
    if (w.busy) return;
    stopWechatPoll();
    const seq = ++w.seq;
    w.busy = 'pair';
    w.error = '';
    w.notice = '';
    w.pairExpiredReason = '';
    render({ preserveScroll: true });
    try {
      const result = await pluginRpc('onboarding-wechat-pair-start', {});
      if (seq !== w.seq || !state.open) return;
      if (!result || typeof result.code !== 'string' || typeof result.pairingId !== 'string') {
        throw new Error('没有获取到绑定口令，请稍后重试。');
      }
      w.pairing = { ...result, attemptsRemaining: PAIRING_MAX_ATTEMPTS };
      w.screen = 'pairing';
      w.busy = '';
      w.announce = '请在微信里发送绑定口令。';
      render({ focusToken: 'heading' });
      startWechatPairingPoll();
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      w.screen = w.pairing ? 'pairing' : 'pair-intro';
      w.error = wcFriendlyError(error);
      render({ preserveScroll: true });
    }
  }

  function handleWechatChange() {
    const w = state.wechat;
    if (w.busy) return;
    const overview = w.overview || {};
    stopWechatPoll();
    w.intent = 'change';
    w.error = '';
    w.notice = '';
    w.test = null;
    w.requestId = '';
    w.selectedTarget = '';
    w.screen = wcDefaultScreen(overview, 'change');
    w.announce = '选择接收微信。';
    render({ focusToken: 'heading' });
  }

  async function handleWechatCancelChange() {
    const w = state.wechat;
    if (w.busy) return;
    stopWechatPoll();
    const overview = w.overview || {};
    w.error = '';
    w.notice = '';
    w.test = null;
    w.requestId = '';
    w.selectedTarget = '';
    w.draft = null;
    w.intent = overview.inUse ? 'manage' : 'onboard';
    w.screen = wcDefaultScreen(overview, w.intent);
    render({ focusToken: 'heading' });
  }

  async function handleWechatSendTest(forceNewRequest) {
    const w = state.wechat;
    if (w.busy) return;
    const overview = w.overview || {};
    const target = wcTarget(overview, w.selectedTarget);
    if (!target) {
      w.screen = 'pair-intro';
      w.error = '请先选择一个接收微信。';
      render({ focusToken: 'heading' });
      return;
    }
    if (!target.available) {
      w.screen = 'ready';
      w.error = '这个微信暂时不可用。请用这个微信给连接器发一条私聊，然后重新检查。';
      render({ preserveScroll: true });
      return;
    }
    if (forceNewRequest !== false || !w.requestId) w.requestId = wcNewRequestId();
    const generation = target.generation || overview.generation || '';
    const seq = ++w.seq;
    w.busy = 'sending';
    w.error = '';
    w.notice = '';
    w.test = null;
    w.screen = 'ready';
    render({ preserveScroll: true });
    try {
      const result = await pluginRpc('onboarding-wechat-test', {
        targetRef: target.targetRef,
        generation,
        requestId: w.requestId,
      });
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (result && (result.state === 'accepted' || result.state === 'unknown')) {
        w.test = {
          editFence: overview.editFence,
          preferences: overview.preferences,
          testId: result.testId,
          code: result.code,
          state: result.state,
          targetRef: target.targetRef,
          targetLabel: target.label,
          generation,
          requestId: w.requestId,
          expiresAt: result.expiresAt,
        };
        w.screen = 'sent';
        w.announce =
          result.state === 'accepted'
            ? '测试提醒已提交给微信，请核对消息。'
            : '暂时无法确认测试是否已发出，请核对微信消息。';
        render({ focusToken: 'heading' });
      } else if (result && result.state === 'sending') {
        w.screen = 'retry-send';
        w.notice = '测试还在发送，可以稍后检查结果。';
        render({ focusToken: 'heading' });
      } else {
        w.error =
          result && result.reason === 'needs_login'
            ? '微信登录已失效，请重新扫码。'
            : '测试提醒没有发出。请检查微信连接后重试。';
        w.screen = 'ready';
        render({ focusToken: 'heading' });
      }
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      w.error = wcFriendlyError(error);
      w.screen = 'retry-send';
      render({ focusToken: 'heading' });
    }
  }

  async function handleWechatTestReceived() {
    const w = state.wechat;
    if (w.busy) return;
    const test = w.test;
    if (!test || !test.testId) {
      w.error = '请先发送一条测试提醒，收到后再确认。';
      w.screen = 'ready';
      render({ focusToken: 'heading' });
      return;
    }
    const overview = w.overview || {};
    const seq = ++w.seq;
    w.error = '';
    w.notice = '';
    w.busy = 'confirming';
    render({ preserveScroll: true });
    if (wcIsCurrent(overview, test.targetRef)) {
      // Re-testing the already active recipient changes no configuration.
      w.busy = '';
      w.test = null;
      w.intent = 'manage';
      await loadWechat({ resetScreen: true });
      return;
    }
    const preferences = test.preferences || {};
    try {
      const result = await pluginRpc('onboarding-wechat-confirm', {
        editFence: test.editFence,
        testId: test.testId,
        targetRef: test.targetRef,
        generation: test.generation,
        preferences,
      });
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (result && result.state === 'saved') {
        w.test = null;
        w.requestId = '';
        w.intent = 'manage';
        await loadWechat({ resetScreen: true });
      } else if (result && result.state === 'pending') {
        if (typeof result.generation === 'string' && result.generation) test.generation = result.generation;
        w.screen = 'pending';
        w.pendingTarget = test.targetRef;
        w.pendingMode = 'on';
        w.pendingPrefs = preferences;
        w.notice = result.message || '保存请求已提交，正在核对实际设置。';
        render({ focusToken: 'heading' });
      } else if (result && result.state === 'conflict') {
        await reloadWechatConflict();
      } else {
        await reloadWechatAfterConfirmFailure((result && result.message) || '没有保存成功，请重试。');
      }
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (wcAmbiguousSaveError(error)) {
        w.screen = 'pending';
        w.pendingTarget = test.targetRef;
        w.pendingMode = 'on';
        w.pendingPrefs = preferences;
        w.error = '';
        w.notice = '保存结果还没有确认，正在核对实际设置。';
        render({ focusToken: 'heading' });
        return;
      }
      await reloadWechatAfterConfirmFailure(wcFriendlyError(error));
    }
  }

  async function handleWechatCheck() {
    const w = state.wechat;
    if (w.busy) return;
    const test = w.test;
    if (!test) {
      w.error = '没有可以检查的测试。请先发送一条测试提醒。';
      render({ preserveScroll: true });
      return;
    }
    const seq = ++w.seq;
    w.busy = 'checking';
    w.error = '';
    w.notice = '';
    render({ preserveScroll: true });
    try {
      const results = await Promise.all([
        pluginRpc('onboarding-wechat-test-status', {
          testId: test.testId,
          targetRef: test.targetRef,
          generation: test.generation,
        }),
        pluginRpc('onboarding-wechat-inspect', {}).catch(function () {
          return null;
        }),
      ]);
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      const status = results[0] && results[0].test ? results[0].test.state : 'missing';
      const overview = results[1];
      if (overview && typeof overview === 'object') w.overview = overview;
      let title = '暂时无法确认送达';
      let message = '没有找到这条测试的结果。可以重新发送一条测试提醒。';
      if (overview && !overview.loggedIn) {
        title = '微信登录已失效';
        message = '请重新扫码登录，再发送一条测试提醒。';
      } else if (status === 'accepted') {
        title = '微信已受理这条测试';
        message = '微信服务已接收这条测试，但本机还没有收到手机是否显示的送达回执。请检查对应微信；如果确实没有收到，可以再发一条测试。';
      } else if (status === 'failed') {
        title = '这条测试没有发出';
        message = '微信服务没有接受这条测试。请检查连接后重新发送，或换一个接收微信。';
      } else if (status === 'unknown') {
        title = '暂时无法确认是否送达';
        message = '微信服务没有返回确定结果。如果已经看到核对码，可以返回核对；否则请主动再发一条测试。';
      } else if (status === 'expired' || status === 'superseded') {
        title = '这条测试已失效';
        message = '这条测试已经过期，或者你后来又发了一条新的测试。请重新发送测试提醒。';
      } else if (status === 'sending') {
        title = '测试还在发送';
        message = '微信服务还在处理这条测试，请稍后返回核对或再检查一次。';
      }
      if (overview && overview.inUse && overview.binding && overview.binding.state === 'paused') {
        message += ' ' + (overview.binding.message || '');
      }
      w.checkTitle = title;
      w.checkNote = message;
      w.screen = 'check';
      w.announce = title;
      render({ focusToken: 'heading' });
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      w.screen = 'sent';
      w.error = wcFriendlyError(error);
      render({ focusToken: 'heading' });
    }
  }

  function handleWechatBackToSent() {
    const w = state.wechat;
    if (w.busy) return;
    if (!w.test) {
      w.screen = 'ready';
      render({ focusToken: 'heading' });
      return;
    }
    w.error = '';
    w.notice = '';
    w.screen = 'sent';
    render({ focusToken: 'heading' });
  }

  async function handleWechatRecheckSave() {
    const w = state.wechat;
    if (w.busy) return;
    const seq = ++w.seq;
    w.busy = 'recheck';
    w.error = '';
    render({ preserveScroll: true });
    try {
      const result = await pluginRpc('onboarding-wechat-recheck-save', {
        editFence: w.test?.editFence || w.overview?.editFence,
        generation: w.test?.generation || w.overview?.binding?.generation,
        targetRef: w.pendingTarget,
        expect: w.pendingMode || 'on',
        ...(w.pendingPrefs ? { expectedPreferences: w.pendingPrefs } : {}),
      });
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (result && result.state === 'saved') {
        const wasOff = w.pendingMode === 'off';
        w.pendingTarget = '';
        w.pendingMode = 'on';
        w.pendingPrefs = null;
        w.intent = wasOff ? 'onboard' : 'manage';
        const fresh = await loadWechat({ resetScreen: true });
        if (wasOff && fresh && !fresh.inUse && !fresh.otherChannel) {
          w.notice = '微信提醒已关闭。';
          render({ preserveScroll: true });
        }
      } else {
        w.error = (result && result.message) || '还没有读到新的设置，可以继续检查。';
        render({ preserveScroll: true });
      }
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      // A failed read must not change the original recipient, preferences or close intent.
      w.error = wcAmbiguousSaveError(error) ? '暂时无法核对保存结果，请稍后重试。' : wcFriendlyError(error);
      render({ preserveScroll: true });
    }
  }

  function handleWechatManagePrefs() {
    const w = state.wechat;
    if (w.busy) return;
    const prefs = (w.overview && w.overview.preferences) || {};
    w.draft = {
      timing: prefs.timing === 'always' ? 'always' : 'leaving',
      confirmations: prefs.confirmations !== false,
      mentions: prefs.mentions !== false,
      done: prefs.done !== false,
    };
    w.error = '';
    w.notice = '';
    w.screen = 'preferences';
    render({ focusToken: 'heading' });
  }

  function handleWechatCancelPrefs() {
    const w = state.wechat;
    if (w.busy) return;
    w.draft = null;
    w.error = '';
    w.notice = '';
    w.screen = 'active';
    render({ focusToken: 'heading' });
  }

  async function handleWechatSavePrefs() {
    const w = state.wechat;
    if (w.busy) return;
    const draft = w.draft || {};
    if (!draft.confirmations && !draft.mentions && !draft.done) {
      w.error = '至少选择一项提醒，或返回关闭微信提醒。';
      render({ preserveScroll: true });
      return;
    }
    const seq = ++w.seq;
    w.busy = 'saving-prefs';
    w.error = '';
    w.notice = '';
    render({ preserveScroll: true });
    try {
      const result = await pluginRpc('onboarding-wechat-save-preferences', {
        editFence: w.overview.editFence,
        timing: draft.timing === 'always' ? 'always' : 'leaving',
        confirmations: Boolean(draft.confirmations),
        mentions: Boolean(draft.mentions),
        done: Boolean(draft.done),
      });
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (result && result.state === 'saved') {
        w.draft = null;
        w.intent = 'manage';
        await loadWechat({ resetScreen: true });
      } else if (result && result.state === 'conflict') {
        await reloadWechatConflict();
      } else if (result && result.state === 'pending') {
        w.screen = 'pending';
        w.pendingMode = 'on';
        w.pendingPrefs = {
          timing: draft.timing === 'always' ? 'always' : 'leaving',
          confirmations: Boolean(draft.confirmations),
          mentions: Boolean(draft.mentions),
          done: Boolean(draft.done),
        };
        w.pendingTarget =
          (w.overview && w.overview.binding && w.overview.binding.targetRef) || '';
        w.notice = result.message || '保存请求已提交，正在核对实际设置。';
        render({ focusToken: 'heading' });
      } else {
        w.error = (result && result.message) || '没有保存成功，请重试。';
        render({ preserveScroll: true });
      }
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (wcAmbiguousSaveError(error)) {
        w.screen = 'pending';
        w.pendingMode = 'on';
        w.pendingPrefs = { ...draft };
        w.pendingTarget = w.overview.binding.targetRef;
        w.notice = '保存结果还没有确认，请重新检查。';
      } else {
        w.error = wcFriendlyError(error);
      }
      render({ preserveScroll: true });
    }
  }

  function handleWechatClose() {
    const w = state.wechat;
    if (w.busy) return;
    w.error = '';
    w.notice = '';
    w.screen = 'close-confirm';
    render({ focusToken: 'heading' });
  }

  function handleWechatCloseCancel() {
    const w = state.wechat;
    if (w.busy) return;
    w.error = '';
    w.notice = '';
    w.screen = wcDefaultScreen(w.overview, 'manage');
    render({ focusToken: 'heading' });
  }

  async function handleWechatDisable() {
    const w = state.wechat;
    if (w.busy) return;
    const seq = ++w.seq;
    w.busy = 'disabling';
    w.error = '';
    w.notice = '';
    render({ preserveScroll: true });
    try {
      const result = await pluginRpc('onboarding-wechat-disable', { editFence: w.overview.editFence });
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (result && result.state === 'saved') {
        w.pendingTarget = '';
        w.pendingMode = 'on';
        w.pendingPrefs = null;
        w.intent = 'onboard';
        const fresh = await loadWechat({ resetScreen: true });
        if (!fresh || fresh.inUse || fresh.otherChannel) return;
        w.notice = '微信提醒已关闭。';
        render({ preserveScroll: true });
      } else if (result && result.state === 'conflict') {
        await reloadWechatConflict();
      } else if (result && result.state === 'pending') {
        w.screen = 'pending';
        w.pendingMode = 'off';
        w.pendingTarget = '';
        w.pendingPrefs = null;
        w.notice = result.message || '关闭请求已提交，正在核对实际设置。';
        render({ focusToken: 'heading' });
      } else {
        w.screen = 'close-confirm';
        w.error = (result && result.message) || '没有关闭成功，请重试。';
        render({ focusToken: 'heading' });
      }
    } catch (error) {
      if (seq !== w.seq || !state.open) return;
      w.busy = '';
      if (wcAmbiguousSaveError(error)) {
        w.screen = 'pending';
        w.pendingMode = 'off';
        w.pendingTarget = '';
        w.pendingPrefs = null;
        w.error = '';
        w.notice = '关闭请求还没有确认，正在核对实际设置。';
        render({ focusToken: 'heading' });
        return;
      }
      w.screen = 'close-confirm';
      w.error = wcFriendlyError(error);
      render({ focusToken: 'heading' });
    }
  }

  async function handleWechatTestCurrent() {
    const w = state.wechat;
    if (w.busy) return;
    const overview = w.overview || {};
    const targetRef = overview.binding && overview.binding.targetRef;
    if (!targetRef || !wcTarget(overview, targetRef)) {
      w.error = '原来的接收微信暂时不可用，请重新选择。';
      w.screen = overview.inUse ? 'paused' : 'error';
      render({ focusToken: 'heading' });
      return;
    }
    w.selectedTarget = targetRef;
    w.test = null;
    w.requestId = '';
    w.error = '';
    w.notice = '';
    await handleWechatSendTest(true);
  }

  async function handleAction(action, element) {
    if (action === 'close') {
      closeWizard();
      return;
    }
    if (action === 'goto') {
      const step = Number(element.getAttribute('data-step'));
      if (Number.isInteger(step) && step >= 1 && step <= 3) {
        if (step !== 3 && state.step === 3) resetWechatUi();
        state.step = step;
        if (state.status && state.status.allComplete) state.reviewing = true;
        if (step === 3) enterWechatStep();
        else render({ focusToken: 'heading' });
      }
      return;
    }
    if (action === 'next') {
      if (state.step < 3) {
        state.step += 1;
        if (state.status && state.status.allComplete) state.reviewing = true;
        if (state.step === 3) enterWechatStep();
        else render({ focusToken: 'heading' });
      }
      return;
    }
    if (action === 'prev') {
      if (state.step > 1) {
        if (state.step === 3) resetWechatUi();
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
    if (action === 'wechat-refresh') {
      await handleWechatRefresh();
      return;
    }
    if (action === 'wechat-login-start') {
      await handleWechatLoginStart();
      return;
    }
    if (action === 'wechat-login-intro') {
      stopWechatPoll();
      state.wechat.error = '';
      state.wechat.notice = '';
      state.wechat.screen = 'login-intro';
      render({ focusToken: 'heading' });
      return;
    }
    if (action === 'wechat-pair-start') {
      await handleWechatPairStart();
      return;
    }
    if (action === 'wechat-change') {
      handleWechatChange();
      return;
    }
    if (action === 'wechat-cancel-change') {
      await handleWechatCancelChange();
      return;
    }
    if (action === 'wechat-copy-pairing') {
      const w = state.wechat;
      const code = w.pairing && w.pairing.code;
      if (!code) return;
      try {
        await copyTextToClipboard('绑定 ' + code);
        if (!state.open) return;
        w.error = '';
        w.notice = '已复制整条口令「绑定 ' + code + '」。请到微信私聊里粘贴发送。';
        render({ preserveScroll: true });
      } catch {
        if (!state.open) return;
        w.notice = '';
        w.error = '没有自动复制成功。请长按或选中上面的「绑定 ' + code + '」手动复制。';
        render({ preserveScroll: true });
      }
      return;
    }
    if (action === 'wechat-send-test') {
      await handleWechatSendTest(true);
      return;
    }
    if (action === 'wechat-send-retry') {
      await handleWechatSendTest(false);
      return;
    }
    if (action === 'wechat-resend-test') {
      await handleWechatSendTest(true);
      return;
    }
    if (action === 'wechat-test-received') {
      await handleWechatTestReceived();
      return;
    }
    if (action === 'wechat-check') {
      await handleWechatCheck();
      return;
    }
    if (action === 'wechat-back-to-sent') {
      handleWechatBackToSent();
      return;
    }
    if (action === 'wechat-recheck-save') {
      await handleWechatRecheckSave();
      return;
    }
    if (action === 'wechat-manage-prefs') {
      handleWechatManagePrefs();
      return;
    }
    if (action === 'wechat-cancel-prefs') {
      handleWechatCancelPrefs();
      return;
    }
    if (action === 'wechat-save-prefs') {
      await handleWechatSavePrefs();
      return;
    }
    if (action === 'wechat-close') {
      handleWechatClose();
      return;
    }
    if (action === 'wechat-close-cancel') {
      handleWechatCloseCancel();
      return;
    }
    if (action === 'wechat-close-confirm') {
      await handleWechatDisable();
      return;
    }
    if (action === 'wechat-test-current') {
      await handleWechatTestCurrent();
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

  function normalizedPushChannel(status) {
    return status && typeof status.pushChannel === 'string' && status.pushChannel ? status.pushChannel : 'off';
  }

  function hasSetupHistory() {
    const record = readSetupRecord();
    return Boolean(record.autoShown || record.dismissedAt || record.completedAt || record.lastChannel);
  }

  // Re-open the WeChat step when the owner selects the WeChat channel in plugin
  // settings. The generic config form does not emit a console event, and a
  // dismissed guide stays dismissed for the initial auto-open. Poll only the
  // just-changed select value for a short window, then let onboarding-status
  // decide whether the channel is actually saved and still unconfigured.
  async function syncClosedPushChannel(expectedChannel, maxAttempts) {
    if (state.open) return;
    const seq = ++state.channelCheckSeq;
    const attempts = Math.max(1, maxAttempts || 1);
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (expectedChannel !== undefined) await delay(attempt === 0 ? 350 : 400);
      if (seq !== state.channelCheckSeq || state.open) return;
      let status;
      try {
        status = await fetchStatus({ force: attempt >= 2 });
      } catch {
        continue;
      }
      if (seq !== state.channelCheckSeq || state.open) return;
      const channel = normalizedPushChannel(status);
      state.lastChannel = channel;
      if (expectedChannel !== undefined && channel !== expectedChannel) continue;
      if (channel !== 'wechat-personal') {
        writeSetupRecord({ lastChannel: channel });
        return;
      }
      if (status.pushConfigured || status.allComplete) {
        writeSetupRecord({ lastChannel: channel });
        return;
      }
      if (readSetupRecord().lastChannel === 'wechat-personal') return;
      writeSetupRecord({ lastChannel: channel });
      await openWizard({ step: 3, auto: true });
      return;
    }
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
      state.lastChannel = normalizedPushChannel(status);
      if (!status || status.pushConfigured || status.allComplete) {
        state.autoDone = true;
        writeSetupRecord({ autoShown: true, lastChannel: normalizedPushChannel(status) });
        return;
      }
      state.autoDone = true;
      writeSetupRecord({ autoShown: true, lastChannel: normalizedPushChannel(status) });
      openAccess();
    } catch {
      if (attempt < 7) {
        state.autoAttempts = attempt + 1;
        scheduleAutoOpen(attempt + 1);
      } else {
        state.autoDone = true;
      }
    }
  }

  function openAccess() {
    state.autoDone = true;
    if (state.open) return;
    if (typeof window.__CLOWDER_ACCESS__ === 'function') {
      window.__CLOWDER_ACCESS__(pluginRpc, step => void openWizard({manual:true,step}));
    } else {
      void openWizard({manual:true});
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
        openAccess();
      },
      true,
    );
  }

  function init() {
    bindGuideEntry();
    document.addEventListener(
      'change',
      function (event) {
        const target = event.target;
        if (!target || target.tagName !== 'SELECT' || target.id !== PUSH_CHANNEL_SELECT_ID) return;
        state.channelInputAt = Date.now();
        void syncClosedPushChannel(typeof target.value === 'string' ? target.value : '', 20);
      },
      true,
    );
    window.addEventListener('focus', function () {
      if (state.open) void pollStatus();
      else if (hasSetupHistory()) void syncClosedPushChannel(undefined, 1);
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (state.open) void pollStatus();
      else if (hasSetupHistory()) void syncClosedPushChannel(undefined, 1);
    });
    scheduleAutoOpen(0);
    if (hasSetupHistory()) {
      void syncClosedPushChannel(undefined, 1);
      // A window restored while the UU runtime is still starting can fail its
      // first status read. Retry a few times so an already-dismissed guide
      // resumes once the runtime is ready, unless the user just changed the
      // channel select (that path has its own save-and-open polling).
      [1500, 4000, 8000, 15000].forEach(function (wait) {
        window.setTimeout(function () {
          if (state.open || !hasSetupHistory()) return;
          if (Date.now() - state.channelInputAt < 15000) return;
          void syncClosedPushChannel(undefined, 1);
        }, wait);
      });
    }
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
        wechatScreen: state.wechat.screen,
        wechatOverview: state.wechat.overview,
        wechatIntent: state.wechat.intent,
        wechatError: state.wechat.error,
        wechatBusy: state.wechat.busy,
        wechatTest: state.wechat.test,
      };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
