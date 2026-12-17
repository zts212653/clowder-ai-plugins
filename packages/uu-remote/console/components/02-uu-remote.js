/* official.uu-remote — Native Console Portrait Rotation, Drag-Scroll & Built-in Upright Pinyin Keyboard */
(function () {
  'use strict';

  const PLUGIN_ID = 'official.uu-remote';
  if (window.__CLOWDER_UU_REMOTE_CONSOLE__) {
    window.__CLOWDER_UU_REMOTE_CONSOLE__.refresh();
    return;
  }

  const SESSION_ROT_KEY = 'clowder.uuRemote.rot.v2';
  const PREFS_KEY = 'clowder.uuRemote.prefs';
  const AUTO_ROT_KEY = 'clowder.uuRemote.autoRot.v1';
  const AUTO_PROBE_MS = 2500;
  const WIDTH_PRESETS = [412, 375, 460];
  const QUICK_PHRASES = ['继续推进', '按推荐方案执行', '跑测试并汇报', '汇总当前进度', '先暂停等我回电脑'];

  const EN_ROWS = [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
  ];

  const NUM_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '/', ':', ';', '(', ')', '"', "'", '@', '¥'],
    ['?', '!', '，', '。', '_', '#', '*', '~'],
  ];

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      return {
        lastRot: ['cw', 'ccw', 'upright'].includes(raw.lastRot) ? raw.lastRot : 'ccw',
        widthPreset: WIDTH_PRESETS.includes(Number(raw.widthPreset)) ? Number(raw.widthPreset) : 412,
        phrasesOpen: Boolean(raw.phrasesOpen),
        imeLang: raw.imeLang === 'en' ? 'en' : 'zh',
      };
    } catch {
      return { lastRot: 'ccw', widthPreset: 412, phrasesOpen: false, imeLang: 'zh' };
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          lastRot: state.lastRot,
          widthPreset: state.widthPreset,
          phrasesOpen: state.phrasesOpen,
          imeLang: state.imeLang === 'num' ? 'zh' : state.imeLang,
        }),
      );
    } catch {
      /* ignore quota */
    }
  }

  function initialRot() {
    try {
      const url = new URL(window.location.href);
      const q = url.searchParams.get('uu_rot');
      if (q && ['off', 'cw', 'ccw', 'upright'].includes(q)) {
        url.searchParams.delete('uu_rot');
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
        sessionStorage.setItem(SESSION_ROT_KEY, q);
        return q;
      }
      const saved = sessionStorage.getItem(SESSION_ROT_KEY);
      if (saved && ['off', 'cw', 'ccw', 'upright'].includes(saved)) return saved;
    } catch {
      /* ignore */
    }
    return 'off';
  }

  const prefs = loadPrefs();
  const state = {
    rot: initialRot(),
    lastRot: prefs.lastRot,
    widthPreset: prefs.widthPreset,
    manualKbdLift: false,
    phrasesOpen: false,
    navOpen: false,
    panelOpen: false,
    scale: 1,
    draftReadyToSend: false,
    manualOffOnPortrait: false,
    imeOpen: false,
    imeLang: prefs.imeLang, // 'zh' | 'en' | 'num'
    imePrevLang: prefs.imeLang,
    imeShift: false,
    imeBuffer: '',
    imeDisplayPy: '',
    imeCandidates: [],
  };
  if (state.rot !== 'off') state.lastRot = state.rot;

  const autoState = {
    phase: 'idle',
    previousRot: 'off',
    sessionKey: '',
    suppressedSessionKey: '',
    lastLandscapeRot: 'ccw',
    loadedActive: false,
    loadedSuppressed: false,
    pendingRestore: false,
    pendingRestoreAt: 0,
    missCount: 0,
    restoreOnSessionEnd: false,
    timer: null,
    startTimer: null,
    probing: false,
    focusRequested: false,
  };

  function loadAutoState() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(AUTO_ROT_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return;
      if (['off', 'cw', 'ccw', 'upright'].includes(raw.previousRot)) autoState.previousRot = raw.previousRot;
      if (typeof raw.sessionKey === 'string') autoState.sessionKey = raw.sessionKey;
      if (typeof raw.suppressedSessionKey === 'string') autoState.suppressedSessionKey = raw.suppressedSessionKey;
      if (raw.lastLandscapeRot === 'cw' || raw.lastLandscapeRot === 'ccw') {
        autoState.lastLandscapeRot = raw.lastLandscapeRot;
      }
      autoState.restoreOnSessionEnd = raw.restoreOnSessionEnd === true;
      autoState.loadedActive = raw.active === true;
      autoState.loadedSuppressed = raw.suppressed === true;
      autoState.phase = autoState.loadedSuppressed ? 'suppressed' : autoState.loadedActive ? 'active' : 'idle';
    } catch {
      /* ignore malformed persistence */
    }
  }

  function saveAutoState() {
    try {
      if (autoState.phase === 'idle') {
        sessionStorage.removeItem(AUTO_ROT_KEY);
        return;
      }
      sessionStorage.setItem(
        AUTO_ROT_KEY,
        JSON.stringify({
          active: autoState.phase === 'active',
          suppressed: autoState.phase === 'suppressed',
          previousRot: autoState.previousRot,
          sessionKey: autoState.sessionKey,
          suppressedSessionKey: autoState.suppressedSessionKey,
          lastLandscapeRot: autoState.lastLandscapeRot,
          restoreOnSessionEnd: autoState.restoreOnSessionEnd,
        }),
      );
    } catch {
      /* ignore quota */
    }
  }

  loadAutoState();

  let barEl = null;
  let scrimEl = null;
  let imeEl = null;
  let activeInputEl = null;
  let rafInertia = 0;
  let swallowClickUntil = 0;
  let bsHoldTimer = 0;
  let bsRepeatTimer = 0;
  let imeQuerySeq = 0;
  let imeQueryPromise = null;
  let smartImeCsrfPromise = null;
  let smartImeResolvedBase = null;
  let candPress = null;
  let deferredImeResult = null;
  let lastCandPickAt = 0;
  let imeGestureActive = false;
  let imeGesturePointerId = null;
  let imeRenderPending = false;
  let imeCloseTimer = 0;
  let lastImePointerAt = 0;

  function smartImeFallbackBase() {
    if (location.port === '3003') return `${location.protocol}//${location.hostname}:3004`;
    return location.origin;
  }

  function smartImeCsrf(base) {
    if (!smartImeCsrfPromise) {
      smartImeCsrfPromise = fetch(`${base}/api/session`, { credentials: 'include' })
        .then((response) => (response.ok ? response.json() : null))
        .then((body) => (body && typeof body.csrfToken === 'string' ? body.csrfToken : ''))
        .catch(() => '');
    }
    return smartImeCsrfPromise;
  }

  async function smartImeRpc(op, payload) {
    const bases =
      smartImeResolvedBase !== null
        ? [smartImeResolvedBase]
        : ['', smartImeFallbackBase()].filter((v, idx, arr) => arr.indexOf(v) === idx);
    let lastErr = null;
    for (let i = 0; i < bases.length; i++) {
      const base = bases[i];
      let retriedCsrf = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const csrfToken = await smartImeCsrf(base);
          const response = await fetch(`${base}/api/plugins/official.uu-remote/panel/rpc`, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'content-type': 'application/json',
              ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
            },
            body: JSON.stringify({ op, payload }),
          });
          if (response.status === 403 && !retriedCsrf) {
            retriedCsrf = true;
            smartImeCsrfPromise = null;
            continue;
          }
          if ((response.status === 404 || response.status === 502) && bases.length > 1 && i === 0) {
            smartImeCsrfPromise = null;
            break;
          }
          const body = await response.json().catch(() => ({}));
          if (!response.ok || body.error) throw new Error(body.error || `input method request failed (${response.status})`);
          smartImeResolvedBase = base;
          return body.result;
        } catch (err) {
          lastErr = err;
          if (bases.length > 1 && i === 0) {
            smartImeCsrfPromise = null;
            break;
          }
          break;
        }
      }
    }
    throw lastErr || new Error('input method request failed');
  }

  async function probeDisplay(options = {}) {
    const screenInfo = {
      width: Number(screen.width) || 0,
      height: Number(screen.height) || 0,
      availWidth: Number(screen.availWidth) || 0,
      availHeight: Number(screen.availHeight) || 0,
      availLeft: Number(screen.availLeft) || 0,
      availTop: Number(screen.availTop) || 0,
      isExtended: screen.isExtended === true,
      orientation: screen.orientation && typeof screen.orientation.type === 'string' ? screen.orientation.type : null,
    };
    const windowInfo = {
      innerWidth: Number(window.innerWidth) || 0,
      innerHeight: Number(window.innerHeight) || 0,
      outerWidth: Number(window.outerWidth) || 0,
      outerHeight: Number(window.outerHeight) || 0,
      screenX: Number(window.screenX) || 0,
      screenY: Number(window.screenY) || 0,
      devicePixelRatio: Number(window.devicePixelRatio) || 1,
    };
    const screenDetails = { permission: 'unavailable', current: null, screens: [] };
    let screenDetailsError = null;
    try {
      if (navigator.permissions && typeof navigator.permissions.query === 'function') {
        const permission = await navigator.permissions.query({ name: 'window-management' });
        screenDetails.permission = permission && typeof permission.state === 'string' ? permission.state : 'unavailable';
        if (
          (screenDetails.permission === 'granted' || options.requestPermission === true) &&
          typeof window.getScreenDetails === 'function'
        ) {
          const details = await window.getScreenDetails();
          const shape = (item) => ({
            label: typeof item.label === 'string' ? item.label : '',
            width: Number(item.width) || 0,
            height: Number(item.height) || 0,
            availLeft: Number(item.availLeft) || 0,
            availTop: Number(item.availTop) || 0,
            isPrimary: item.isPrimary === true,
            isInternal: item.isInternal === true,
          });
          screenDetails.current = details.currentScreen ? shape(details.currentScreen) : null;
          screenDetails.screens = Array.isArray(details.screens) ? details.screens.map(shape) : [];
        }
      }
    } catch (error) {
      screenDetailsError = String(error && error.message ? error.message : error).slice(0, 200);
    }

    let host = null;
    let probeError = null;
    try {
      host = await smartImeRpc('display-probe', {});
    } catch (error) {
      probeError = String(error && error.message ? error.message : error).slice(0, 200);
    }
    const displays = host && Array.isArray(host.displays) ? host.displays : [];
    const matcher =
      typeof globalThis === 'object' && globalThis && globalThis.__CLOWDER_UU_DISPLAY_MATCH__;
    const matchedDisplay =
      matcher && typeof matcher.matchDisplayForWindow === 'function'
        ? matcher.matchDisplayForWindow(displays, windowInfo)
        : null;

    return {
      timestamp: Date.now(),
      screen: screenInfo,
      window: windowInfo,
      screenDetails,
      ...(screenDetailsError ? { screenDetailsError } : {}),
      displays,
      hasAttachedDesktopDisplay: host && host.hasAttachedDesktopDisplay === true,
      uuRuntime: host && host.uuRuntime ? host.uuRuntime : null,
      matchedDisplay,
      hostSupported: Boolean(host && host.supported),
      autoRotateMode:
        host && (host.autoRotateMode === 'off' || host.autoRotateMode === 'auto' || host.autoRotateMode === 'phone-aspect')
          ? host.autoRotateMode
          : 'phone-aspect',
      ...(probeError ? { probeError } : {}),
    };
  }

  function isPluginEnabled() {
    if (typeof plugOn === 'function') {
      try {
        return Boolean(plugOn(PLUGIN_ID));
      } catch {
        return true;
      }
    }
    return true;
  }

  function widthLabel(w) {
    if (w <= 380) return '大字';
    if (w >= 450) return '紧凑';
    return '412w';
  }

  function isEditableTextInput(el) {
    if (!el || !el.matches) return false;
    // The first-run/WeChat guide owns its own inputs and must never trigger the chat IME.
    if (typeof el.closest === 'function' && el.closest('.uu-setup-overlay')) return false;
    if (el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (el.tagName === 'INPUT') {
      const type = String(el.type || 'text').toLowerCase();
      if (['button', 'checkbox', 'radio', 'range', 'file', 'submit', 'reset', 'color', 'hidden'].includes(type)) {
        return false;
      }
      return !el.disabled && !el.readOnly;
    }
    return Boolean(el.isContentEditable);
  }

  function resolveTargetInput() {
    if (activeInputEl && activeInputEl.isConnected && isEditableTextInput(activeInputEl)) {
      return activeInputEl;
    }
    const fallback = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
    if (fallback) activeInputEl = fallback;
    return fallback;
  }

  function setNativeInputValue(el, nextValue, nextCaret) {
    const isInput = el.tagName === 'INPUT';
    const proto = isInput
      ? window.HTMLInputElement && window.HTMLInputElement.prototype
      : window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && desc.set) desc.set.call(el, nextValue);
    else el.value = nextValue;
    if (typeof el.setSelectionRange === 'function' && typeof nextCaret === 'number') {
      try {
        el.setSelectionRange(nextCaret, nextCaret);
      } catch {
        /* ignore non-selectable input types */
      }
    }
  }

  function insertAtCaret(text) {
    if (!text) return;
    const el = resolveTargetInput();
    if (!el) return;
    if (document.activeElement !== el) {
      el.focus();
    }
    const cur = String(el.value || '');
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
    const nextVal = cur.slice(0, start) + text + cur.slice(end);
    const nextCaret = start + text.length;
    setNativeInputValue(el, nextVal, nextCaret);
    let ev;
    try {
      ev = new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' });
    } catch {
      ev = new Event('input', { bubbles: true });
    }
    el.dispatchEvent(ev);
    if (el.tagName === 'TEXTAREA' && nextCaret >= nextVal.length - 2) {
      el.scrollTop = el.scrollHeight;
    }
  }

  function deleteAtCaret() {
    if (state.imeBuffer.length > 0) {
      state.imeBuffer = state.imeBuffer.slice(0, -1);
      refreshImeQuery();
      renderIme();
      return;
    }
    const el = resolveTargetInput();
    if (!el) return;
    if (document.activeElement !== el) el.focus();
    const cur = String(el.value || '');
    if (!cur.length) return;
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
    let delStart = start;
    if (start === end) {
      if (start <= 0) return;
      // Handle UTF-16 surrogate pairs cleanly
      const prevCode = cur.charCodeAt(start - 1);
      delStart = prevCode >= 0xdc00 && prevCode <= 0xdfff && start >= 2 ? start - 2 : start - 1;
    }
    const nextVal = cur.slice(0, delStart) + cur.slice(end);
    setNativeInputValue(el, nextVal, delStart);
    let ev;
    try {
      ev = new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' });
    } catch {
      ev = new Event('input', { bubbles: true });
    }
    el.dispatchEvent(ev);
  }

  function consumeLettersFromBuffer(rawBuf, letterCount) {
    const buf = String(rawBuf || '');
    const target = Math.max(0, Number(letterCount) || 0);
    if (!target) return '';
    let seenLetters = 0;
    let idx = 0;
    while (idx < buf.length && seenLetters < target) {
      const ch = buf[idx];
      if (ch >= 'a' && ch <= 'z') seenLetters += 1;
      idx += 1;
    }
    while (idx < buf.length && buf[idx] === "'") idx += 1;
    return buf.slice(idx);
  }

  function commitRawImeBuffer() {
    if (!state.imeBuffer) return;
    imeQuerySeq += 1;
    imeQueryPromise = null;
    deferredImeResult = null;
    const rawText = state.imeBuffer.replace(/'/g, '');
    state.imeBuffer = '';
    state.imeDisplayPy = '';
    state.imeCandidates = [];
    if (rawText) insertAtCaret(rawText);
    renderIme();
  }

  function applySmartImeResult(input, result) {
    if (state.imeBuffer !== input || !state.imeOpen) return;
    if (!result || !Array.isArray(result.candidates) || result.candidates.length === 0) return;
    state.imeDisplayPy = result.displayPinyin || input;
    state.imeCandidates = result.candidates;
    renderIme(true);
  }

  function refreshImeQuery() {
    deferredImeResult = null;
    const engine = window.__CLOWDER_UU_IME__;
    const input = state.imeBuffer;
    if (!input || !engine || typeof engine.query !== 'function') {
      imeQuerySeq += 1;
      imeQueryPromise = null;
      state.imeDisplayPy = input;
      state.imeCandidates = input ? [{ text: input.replace(/'/g, ''), consume: input.replace(/'/g, '').length }] : [];
      return;
    }
    const res = engine.query(input);
    state.imeDisplayPy = res.displayPinyin || input;
    state.imeCandidates = res.candidates || [];

    const seq = ++imeQuerySeq;
    const pending = smartImeRpc('ime-query', { input })
      .then((result) => {
        if (seq !== imeQuerySeq || state.imeBuffer !== input || !state.imeOpen) return;
        if (!result || !Array.isArray(result.candidates) || result.candidates.length === 0) return;
        if (candPress) {
          deferredImeResult = { seq, input, result };
          return;
        }
        applySmartImeResult(input, result);
      })
      .catch(() => {
        /* keep the offline result when the local engine is unavailable */
      })
      .finally(() => {
        if (imeQueryPromise === pending) imeQueryPromise = null;
      });
    imeQueryPromise = pending;
  }

  function pickCandidate(index) {
    // Always act immediately on the candidate visually shown on screen (0ms WYSIWYG),
    // invalidating any stale in-flight RPC so indices never shift under the user's finger.
    imeQuerySeq += 1;
    imeQueryPromise = null;
    deferredImeResult = null;
    const cand = state.imeCandidates[index];
    if (!cand) {
      commitRawImeBuffer();
      return;
    }
    if (window.__CLOWDER_UU_IME__ && typeof window.__CLOWDER_UU_IME__.recordPick === 'function') {
      window.__CLOWDER_UU_IME__.recordPick(cand.text);
    }
    void smartImeRpc('ime-pick', { text: cand.text }).catch(() => {});
    insertAtCaret(cand.text);
    const totalLetters = state.imeBuffer.replace(/[^a-z]/g, '').length;
    const remaining = consumeLettersFromBuffer(state.imeBuffer, cand.consume || totalLetters);
    state.imeBuffer = remaining;
    refreshImeQuery();
    renderIme(false);
  }

  function openImeKeyboard(focusComposerIfNeeded) {
    if (focusComposerIfNeeded) {
      const el = resolveTargetInput();
      if (el && document.activeElement !== el) el.focus();
    }
    if (!state.imeOpen) {
      state.imeOpen = true;
      syncAll();
    } else {
      renderIme();
    }
  }

  function clearImeCloseTimer() {
    if (imeCloseTimer) {
      clearTimeout(imeCloseTimer);
      imeCloseTimer = 0;
    }
  }

  function scheduleImeClose() {
    clearImeCloseTimer();
    // Do not let the tap that dismisses the keyboard fall through to a link
    // or button that was previously covered by the keyboard.
    swallowClickUntil = performance.now() + 360;
    imeCloseTimer = setTimeout(function () {
      imeCloseTimer = 0;
      closeImeKeyboard();
    }, 220);
  }

  function isPointInImeHitSlop(event) {
    if (!imeEl || !state.imeOpen || typeof event.clientX !== 'number') return false;
    const rect = imeEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const slop = 18;
    return (
      event.clientX >= rect.left - slop &&
      event.clientX <= rect.right + slop &&
      event.clientY >= rect.top - slop &&
      event.clientY <= rect.bottom + slop
    );
  }

  function endImeGesture(event) {
    if (!imeGestureActive) return;
    if (event && imeGesturePointerId !== null && event.pointerId !== imeGesturePointerId) return;
    imeGestureActive = false;
    imeGesturePointerId = null;
    lastImePointerAt = performance.now();
    if (imeRenderPending) {
      imeRenderPending = false;
      setTimeout(function () {
        if (!imeGestureActive && imeEl && state.imeOpen) renderIme();
      }, 0);
    }
  }

  function closeImeKeyboard() {
    clearImeCloseTimer();
    clearBackspaceTimers();
    imeQuerySeq += 1;
    imeQueryPromise = null;
    state.imeBuffer = '';
    state.imeDisplayPy = '';
    state.imeCandidates = [];
    if (state.imeOpen) {
      state.imeOpen = false;
      syncAll();
    }
  }

  function clearBackspaceTimers() {
    if (bsHoldTimer) {
      clearTimeout(bsHoldTimer);
      bsHoldTimer = 0;
    }
    if (bsRepeatTimer) {
      clearInterval(bsRepeatTimer);
      bsRepeatTimer = 0;
    }
  }

  function isValidRot(value) {
    return ['off', 'cw', 'ccw', 'upright'].includes(value);
  }

  function currentPageTitle() {
    try {
      return String(document.title || '').slice(0, 300);
    } catch {
      return '';
    }
  }

  function requestAutoFocus() {
    if (autoState.focusRequested) return;
    autoState.focusRequested = true;
    try {
      window.focus();
    } catch {
      /* browser may reject scripted focus */
    }
    void smartImeRpc('focus-window', { title: currentPageTitle() }).catch(() => {
      /* focus is best effort; rotation must not fail with it */
    });
  }

  function applyAutoTarget(target, options) {
    if (!target || target.active !== true || !isValidRot(target.targetRot)) return;
    if (options && options.settle === true) {
      settleMobileView(target.targetRot, 'auto');
      return;
    }
    if (state.rot !== target.targetRot) setRot(target.targetRot, { source: 'auto' });
  }

  function resetAutoState() {
    autoState.phase = 'idle';
    autoState.sessionKey = '';
    autoState.suppressedSessionKey = '';
    autoState.pendingRestore = false;
    autoState.pendingRestoreAt = 0;
    autoState.focusRequested = false;
    autoState.loadedActive = false;
    autoState.loadedSuppressed = false;
    autoState.missCount = 0;
    autoState.restoreOnSessionEnd = false;
    saveAutoState();
  }

  function finishAutoRestore() {
    const previous = autoState.previousRot || 'off';
    resetAutoState();
    setRot(previous, { source: 'restore' });
  }

  function requestAutoRestore() {
    if (autoState.phase !== 'active') {
      resetAutoState();
      return;
    }
    if (state.imeOpen && state.imeBuffer.length > 0) {
      autoState.pendingRestore = true;
      autoState.pendingRestoreAt = Date.now();
      return;
    }
    finishAutoRestore();
  }

  function tryPendingRestore() {
    if (!autoState.pendingRestore) return false;
    if (state.imeOpen && state.imeBuffer.length > 0 && Date.now() - autoState.pendingRestoreAt < 10000) {
      return true;
    }
    finishAutoRestore();
    return true;
  }

  function handleAutoSnapshot(snapshot) {
    if (!snapshot) return true;
    if (snapshot.probeError) return true;
    if (snapshot.autoRotateMode === 'off') {
      if (autoState.phase === 'active') requestAutoRestore();
      else if (autoState.phase === 'suppressed') resetAutoState();
      return true;
    }
    if (tryPendingRestore()) return true;

    const helper = globalThis && globalThis.__CLOWDER_UU_DISPLAY_MATCH__;
    const target =
      helper && typeof helper.evaluateUuAutoTarget === 'function'
        ? helper.evaluateUuAutoTarget(snapshot, {
            lastLandscapeRot: autoState.lastLandscapeRot,
            autoRotateMode: snapshot.autoRotateMode,
          })
        : { active: false };

    if (autoState.phase === 'active') {
      if (target.active) {
        const focusOnFirstProbe = autoState.loadedActive === true;
        autoState.loadedActive = false;
        autoState.loadedSuppressed = false;
        autoState.missCount = 0;
        if (target.sessionKey && target.sessionKey !== autoState.sessionKey) autoState.sessionKey = target.sessionKey;
        applyAutoTarget(target);
        if (focusOnFirstProbe) requestAutoFocus();
        saveAutoState();
        return true;
      }
      autoState.missCount += 1;
      if (autoState.loadedActive || autoState.missCount >= 2) {
        autoState.loadedActive = false;
        requestAutoRestore();
      }
      return true;
    }

    if (autoState.phase === 'suppressed') {
      if (target.active) {
        autoState.missCount = 0;
        if (target.sessionKey && target.sessionKey !== autoState.suppressedSessionKey) {
          const sameDevice =
            String(target.sessionKey).split(':')[0] ===
            String(autoState.suppressedSessionKey || '').split(':')[0];
          if (sameDevice) return true;
          autoState.phase = 'active';
          autoState.previousRot = state.rot;
          autoState.sessionKey = target.sessionKey;
          autoState.suppressedSessionKey = '';
          autoState.loadedSuppressed = false;
          autoState.focusRequested = false;
          saveAutoState();
          applyAutoTarget(target, { settle: true });
          requestAutoFocus();
        }
        return true;
      }
      autoState.missCount += 1;
      if (autoState.missCount >= 2) {
        // Leaving UU must also undo a rotation the user turned back on after
        // using the manual "桌面" exit inside the same phone session.
        if (autoState.restoreOnSessionEnd) finishAutoRestore();
        else resetAutoState();
      }
      return true;
    }

    if (!target.active) {
      autoState.loadedActive = false;
      autoState.loadedSuppressed = false;
      return true;
    }
    autoState.previousRot = state.rot;
    autoState.phase = 'active';
    autoState.sessionKey = target.sessionKey || '';
    autoState.missCount = 0;
    autoState.loadedActive = false;
    autoState.loadedSuppressed = false;
    autoState.focusRequested = false;
    saveAutoState();
    applyAutoTarget(target, { settle: true });
    requestAutoFocus();
    return true;
  }

  async function autoProbeCycle() {
    if (!isPluginEnabled()) return false;
    if (autoState.probing) return true;
    if (document.visibilityState && document.visibilityState !== 'visible') return true;
    autoState.probing = true;
    try {
      const snapshot = await probeDisplay();
      return handleAutoSnapshot(snapshot);
    } catch {
      return true;
    } finally {
      autoState.probing = false;
    }
  }

  function startAutoProbe() {
    if (autoState.timer || autoState.startTimer) return;
    autoState.startTimer = setTimeout(async () => {
      autoState.startTimer = null;
      const enabled = await autoProbeCycle();
      if (enabled && !autoState.timer) {
        autoState.timer = setInterval(async () => {
          const stillEnabled = await autoProbeCycle();
          if (!stillEnabled && autoState.timer) {
            clearInterval(autoState.timer);
            autoState.timer = null;
          }
        }, AUTO_PROBE_MS);
      }
    }, 1500);
  }

  function setRot(nextRot, options = {}) {
    const valid = isValidRot(nextRot) ? nextRot : 'off';
    const source = options.source === 'auto' || options.source === 'restore' ? options.source : 'manual';
    if (source === 'manual' && autoState.phase === 'active') {
      if (valid === 'off' || valid === 'upright') {
        autoState.phase = 'suppressed';
        autoState.suppressedSessionKey = autoState.sessionKey;
        autoState.restoreOnSessionEnd = false;
        saveAutoState();
      } else if (valid === 'cw' || valid === 'ccw') {
        autoState.lastLandscapeRot = valid;
        saveAutoState();
      }
    } else if (source === 'manual' && autoState.phase === 'suppressed') {
      // Keep the user's chosen direction while the UU session is active, but
      // remember to return to the pre-session rotation once UU disconnects.
      autoState.restoreOnSessionEnd = valid === 'cw' || valid === 'ccw';
      if (autoState.restoreOnSessionEnd) autoState.lastLandscapeRot = valid;
      saveAutoState();
    }
    state.rot = valid;
    if (valid !== 'off') {
      if (source !== 'auto') {
        state.lastRot = valid;
        savePrefs();
      }
      state.manualOffOnPortrait = false;
    } else {
      exitFullscreen();
      if (window.innerHeight > window.innerWidth * 1.2) {
        state.manualOffOnPortrait = true;
      }
      state.navOpen = false;
      state.panelOpen = false;
      state.manualKbdLift = false;
      state.imeOpen = false;
      state.imeBuffer = '';
      setAppNavOpen(false);
    }
    try {
      if (source !== 'auto') sessionStorage.setItem(SESSION_ROT_KEY, valid);
    } catch {
      /* ignore */
    }
    syncAll();
  }

  function setAppNavOpen(open) {
    state.navOpen = Boolean(open);
    const app = document.querySelector('.app');
    if (app) app.classList.toggle('nav-open', state.navOpen);
    const v2 = document.querySelector('.v2-shell');
    if (v2) v2.classList.toggle('nav-open', state.navOpen);
    if (state.navOpen) {
      document.documentElement.setAttribute('data-uu-nav-open', '1');
    } else {
      document.documentElement.removeAttribute('data-uu-nav-open');
    }
    renderBar();
  }

  function insertIntoNativeComposer(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (typeof A === 'object' && A && typeof A.insert === 'function') {
      try {
        A.insert({ into: 'chat-input', text: clean, mode: 'replace' });
        state.draftReadyToSend = true;
        renderBar();
        return;
      } catch {
        /* fall through */
      }
    }
    const ta = document.querySelector('#chat-input, .composer textarea, [data-key="composer"] textarea');
    if (ta) {
      setNativeInputValue(ta, clean, clean.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      state.draftReadyToSend = true;
      renderBar();
    }
  }

  function sendNativeComposer() {
    if (state.imeBuffer) {
      pickCandidate(0);
    }
    state.draftReadyToSend = false;
    if (typeof A === 'object' && A && typeof A.send === 'function') {
      try {
        A.send({ for: 'chat-input' });
        closeImeKeyboard();
        renderBar();
        return;
      } catch {
        /* fall through */
      }
    }
    const btn = document.querySelector(
      '[data-key="composer"] [data-act="send"], .composer [data-act="send"], button[aria-label*="发送"], button[aria-label*="Send"]',
    );
    if (btn && !btn.disabled) btn.click();
    closeImeKeyboard();
    renderBar();
  }

  function handleImeKeyAction(keyType, keyVal) {
    if (keyType === 'char') {
      if (state.imeLang === 'zh' && /^[a-z]$/.test(keyVal)) {
        state.imeBuffer += keyVal;
        refreshImeQuery();
        renderIme();
        return;
      }
      const outChar = state.imeLang === 'en' && state.imeShift ? keyVal.toUpperCase() : keyVal;
      if (state.imeShift) state.imeShift = false;
      insertAtCaret(outChar);
      renderIme();
      return;
    }

    if (keyType === 'sep') {
      if (state.imeBuffer && !state.imeBuffer.endsWith("'")) {
        state.imeBuffer += "'";
        refreshImeQuery();
      } else {
        insertAtCaret('，');
      }
      renderIme();
      return;
    }

    if (keyType === 'shift') {
      state.imeShift = !state.imeShift;
      renderIme();
      return;
    }

    if (keyType === 'lang') {
      if (state.imeBuffer) {
        insertAtCaret(state.imeBuffer);
        state.imeBuffer = '';
        refreshImeQuery();
      }
      state.imeLang = state.imeLang === 'zh' ? 'en' : 'zh';
      state.imePrevLang = state.imeLang;
      state.imeShift = false;
      savePrefs();
      renderIme();
      return;
    }

    if (keyType === 'num') {
      if (state.imeBuffer) pickCandidate(0);
      if (state.imeLang === 'num') {
        state.imeLang = state.imePrevLang || 'zh';
      } else {
        state.imePrevLang = state.imeLang;
        state.imeLang = 'num';
      }
      renderIme();
      return;
    }

    if (keyType === 'space') {
      if (state.imeBuffer) {
        pickCandidate(0);
      } else {
        insertAtCaret(' ');
      }
      return;
    }

    if (keyType === 'at') {
      if (state.imeBuffer) pickCandidate(0);
      insertAtCaret('@');
      return;
    }

    if (keyType === 'newline') {
      if (state.imeBuffer) pickCandidate(0);
      insertAtCaret('\n');
      return;
    }

    if (keyType === 'clear') {
      state.imeBuffer = '';
      refreshImeQuery();
      const el = resolveTargetInput();
      if (el) {
        setNativeInputValue(el, '', 0);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      renderIme();
      return;
    }

    if (keyType === 'punct') {
      if (state.imeBuffer) pickCandidate(0);
      insertAtCaret(keyVal);
      return;
    }

    if (keyType === 'send') {
      if (state.imeBuffer) {
        pickCandidate(0);
      } else {
        sendNativeComposer();
      }
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderIme(preserveCandScroll) {
    if (!imeEl) return;
    if (imeGestureActive) {
      imeRenderPending = true;
      return;
    }
    const prevCandEl = preserveCandScroll ? imeEl.querySelector('.uu-ime-cands') : null;
    const prevScrollLeft = prevCandEl ? prevCandEl.scrollLeft : 0;
    let html = '<div class="uu-ime-top">';
    if (state.imeBuffer) {
      html +=
        '<span class="uu-ime-py-badge" data-ime-raw="1" title="点击直接输入英文">' +
        escapeHtml(state.imeDisplayPy || state.imeBuffer) +
        '</span>';
      html += '<div class="uu-ime-cands">';
      for (let i = 0; i < state.imeCandidates.length; i++) {
        const c = state.imeCandidates[i];
        html +=
          '<button type="button" class="uu-ime-cand" data-ime-cand="' +
          i +
          '"' +
          (i === 0 ? ' data-primary="1"' : '') +
          '>' +
          (i === 0 ? '1.' : '') +
          escapeHtml(c.text) +
          '</button>';
      }
      html += '</div>';
    } else {
      html += '<div class="uu-ime-cands">';
      html += '<button type="button" class="uu-ime-cand" data-quick="1" data-ime-quick="@">@选猫</button>';
      for (let i = 0; i < QUICK_PHRASES.length; i++) {
        const qp = escapeHtml(QUICK_PHRASES[i]);
        html +=
          '<button type="button" class="uu-ime-cand" data-quick="1" data-ime-quick="' + qp + '">' + qp + '</button>';
      }
      html += '</div>';
    }
    html += '<button type="button" class="uu-ime-hide-btn" data-ime-hide="1" title="收起键盘">▾</button>';
    html += '</div>';

    html += '<div class="uu-ime-rows">';
    if (state.imeLang === 'num') {
      html += '<div class="uu-ime-row">';
      for (let i = 0; i < NUM_ROWS[0].length; i++) {
        const k = escapeHtml(NUM_ROWS[0][i]);
        html += '<button type="button" class="uu-ime-key" data-ktype="punct" data-kval="' + k + '">' + k + '</button>';
      }
      html += '</div><div class="uu-ime-row">';
      for (let i = 0; i < NUM_ROWS[1].length; i++) {
        const k = escapeHtml(NUM_ROWS[1][i]);
        html += '<button type="button" class="uu-ime-key" data-ktype="punct" data-kval="' + k + '">' + k + '</button>';
      }
      html += '</div><div class="uu-ime-row">';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="num">ABC</button>';
      for (let i = 0; i < NUM_ROWS[2].length; i++) {
        const k = escapeHtml(NUM_ROWS[2][i]);
        html += '<button type="button" class="uu-ime-key" data-ktype="punct" data-kval="' + k + '">' + k + '</button>';
      }
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="bs">⌫</button>';
      html += '</div><div class="uu-ime-row">';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="num">返回</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="lang">中/英</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="newline">换行</button>';
      html += '<button type="button" class="uu-ime-key" data-wide="space" data-ktype="space">空格</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="clear">清空</button>';
      html += '<button type="button" class="uu-ime-key" data-wide="send" data-ktype="send">发送 ↵</button>';
      html += '</div>';
    } else {
      const isZh = state.imeLang === 'zh';
      html += '<div class="uu-ime-row">';
      for (let i = 0; i < EN_ROWS[0].length; i++) {
        const ch = EN_ROWS[0][i];
        const disp = !isZh && state.imeShift ? ch.toUpperCase() : ch;
        html += '<button type="button" class="uu-ime-key" data-ktype="char" data-kval="' + ch + '">' + disp + '</button>';
      }
      html += '</div><div class="uu-ime-row" data-indent="1">';
      for (let i = 0; i < EN_ROWS[1].length; i++) {
        const ch = EN_ROWS[1][i];
        const disp = !isZh && state.imeShift ? ch.toUpperCase() : ch;
        html += '<button type="button" class="uu-ime-key" data-ktype="char" data-kval="' + ch + '">' + disp + '</button>';
      }
      html += '</div><div class="uu-ime-row">';
      if (isZh) {
        html +=
          '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="sep">' +
          (state.imeBuffer ? "分词'" : '，') +
          '</button>';
      } else {
        html +=
          '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="shift" data-on="' +
          (state.imeShift ? '1' : '0') +
          '">⇧</button>';
      }
      for (let i = 0; i < EN_ROWS[2].length; i++) {
        const ch = EN_ROWS[2][i];
        const disp = !isZh && state.imeShift ? ch.toUpperCase() : ch;
        html += '<button type="button" class="uu-ime-key" data-ktype="char" data-kval="' + ch + '">' + disp + '</button>';
      }
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="bs">⌫</button>';
      html += '</div><div class="uu-ime-row">';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="num">123</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="lang" data-on="' +
        (isZh ? '1' : '0') +
        '">' +
        (isZh ? '中/英' : '英/中') +
        '</button>';
      html += '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="at">@</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-wide="space" data-ktype="space">' +
        (state.imeBuffer ? '选首选词' : isZh ? '中文拼音' : 'Space') +
        '</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-fn="1" data-ktype="punct" data-kval="' +
        (isZh ? '。' : '.') +
        '">' +
        (isZh ? '。' : '.') +
        '</button>';
      html +=
        '<button type="button" class="uu-ime-key" data-wide="send" data-ktype="send">' +
        (state.imeBuffer ? '选定' : '发送 ↵') +
        '</button>';
      html += '</div>';
    }
    html += '</div>';
    imeEl.innerHTML = html;
    if (prevScrollLeft > 0) {
      const nextCandEl = imeEl.querySelector('.uu-ime-cands');
      if (nextCandEl) nextCandEl.scrollLeft = prevScrollLeft;
    }
  }

  function isNonPrimaryButton(event) {
    return typeof event.button === 'number' && event.button !== 0;
  }

  function blockNativeContextMenu(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function ensureDom() {
    if (!document.body) return;
    if (!barEl || !barEl.isConnected) {
      barEl = document.createElement('div');
      barEl.className = 'uu-remote-bar';
      barEl.addEventListener('pointerdown', function (e) {
        if (isNonPrimaryButton(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        // Prevent bar buttons from stealing focus from #chat-input
        if (e.target.closest('[data-uu-cmd="ime"]')) e.preventDefault();
      });
      barEl.addEventListener('contextmenu', blockNativeContextMenu, { capture: true });
      barEl.addEventListener('auxclick', blockNativeContextMenu, { capture: true });
      barEl.addEventListener('click', function (e) {
        if (isNonPrimaryButton(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const btn = e.target.closest('[data-uu-cmd]');
        if (!btn) return;
        e.stopPropagation();
        const cmd = btn.getAttribute('data-uu-cmd');
        if (cmd === 'back') {
          goBackFromSettings();
        } else if (cmd === 'reset') {
          resetMobileView();
        } else if (cmd === 'nav') {
          setAppNavOpen(!state.navOpen);
        } else if (cmd === 'rotate90') {
          toggleRot();
        } else if (cmd === 'cw' || cmd === 'ccw' || cmd === 'upright' || cmd === 'off') {
          setRot(cmd);
        } else if (cmd === 'width') {
          const idx = WIDTH_PRESETS.indexOf(state.widthPreset);
          state.widthPreset = WIDTH_PRESETS[(idx + 1) % WIDTH_PRESETS.length];
          savePrefs();
          syncAll();
        } else if (cmd === 'panel') {
          if (!hasWorkbenchPanel() && typeof A === 'object' && A && typeof A.wsReopen === 'function') {
            try {
              A.wsReopen({}, null);
              state.panelOpen = true;
              setTimeout(syncAll, 500);
              return;
            } catch {
              /* fall through to the existing panel toggle */
            }
          }
          state.panelOpen = !state.panelOpen;
          syncAll();
        } else if (cmd === 'ime') {
          if (state.imeOpen) closeImeKeyboard();
          else openImeKeyboard(true);
        } else if (cmd === 'kbd') {
          state.manualKbdLift = !state.manualKbdLift;
          syncAll();
        } else if (cmd === 'phrases') {
          state.phrasesOpen = !state.phrasesOpen;
          savePrefs();
          syncAll();
        } else if (cmd === 'phrase-fill') {
          insertIntoNativeComposer(btn.getAttribute('data-phrase') || '');
        } else if (cmd === 'phrase-send') {
          sendNativeComposer();
        }
      });
      document.body.appendChild(barEl);
    }

    if (!scrimEl || !scrimEl.isConnected) {
      scrimEl = document.createElement('div');
      scrimEl.className = 'uu-remote-scrim';
      scrimEl.addEventListener('click', function () {
        setAppNavOpen(false);
      });
      document.body.appendChild(scrimEl);
    }

    if (!imeEl || !imeEl.isConnected) {
      imeEl = document.createElement('div');
      imeEl.className = 'uu-ime-dock';
      const preventNativeImeGesture = function (e) {
        const target = e.target && e.target.closest ? e.target : null;
        if (target && target.closest('.uu-ime-rows, .uu-ime-hide-btn')) e.preventDefault();
      };
      imeEl.addEventListener('touchstart', preventNativeImeGesture, { capture: true, passive: false });
      imeEl.addEventListener('touchmove', preventNativeImeGesture, { capture: true, passive: false });
      imeEl.addEventListener('pointerdown', function (e) {
        if (isNonPrimaryButton(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        lastImePointerAt = performance.now();
        imeGestureActive = true;
        imeGesturePointerId = e.pointerId;
        clearImeCloseTimer();
        const keyBtn = e.target.closest('.uu-ime-key');
        const hideBtn = e.target.closest('[data-ime-hide]');
        const candBtn = e.target.closest('[data-ime-cand]');
        const quickBtn = e.target.closest('[data-ime-quick]');
        const rawBadge = e.target.closest('[data-ime-raw]');
        // Prevent any tap inside the virtual keyboard from blurring #chat-input!
        e.preventDefault();
        if (hideBtn) {
          closeImeKeyboard();
          return;
        }
        if (candBtn || quickBtn || rawBadge) {
          const hitEl = candBtn || quickBtn || rawBadge;
          hitEl.setAttribute('data-pressed', '1');
          candPress = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            moved: false,
            candIndex: candBtn ? Number(candBtn.getAttribute('data-ime-cand') || 0) : -1,
            quickText: quickBtn ? quickBtn.getAttribute('data-ime-quick') || '' : '',
            rawPy: Boolean(rawBadge),
          };
          return;
        }
        if (!keyBtn) return;
        keyBtn.setAttribute('data-pressed', '1');
        const ktype = keyBtn.getAttribute('data-ktype');
        const kval = keyBtn.getAttribute('data-kval') || '';
        if (ktype === 'bs') {
          deleteAtCaret();
          clearBackspaceTimers();
          bsHoldTimer = setTimeout(function () {
            bsRepeatTimer = setInterval(deleteAtCaret, 55);
          }, 360);
          return;
        }
        handleImeKeyAction(ktype, kval);
      });

      const flushDeferredIme = function () {
        if (!deferredImeResult) return;
        const pending = deferredImeResult;
        deferredImeResult = null;
        if (pending.seq === imeQuerySeq) {
          applySmartImeResult(pending.input, pending.result);
        }
      };

      const clearPressedAttrs = function () {
        clearBackspaceTimers();
        if (!imeEl) return;
        const pressed = imeEl.querySelectorAll('[data-pressed="1"]');
        for (let i = 0; i < pressed.length; i++) pressed[i].removeAttribute('data-pressed');
      };

      window.addEventListener(
        'pointermove',
        function (e) {
          if (!candPress || (candPress.pointerId !== null && e.pointerId !== candPress.pointerId)) return;
          const d = screenDeltaToLocal(e.clientX - candPress.startX, e.clientY - candPress.startY);
          if (Math.hypot(d.x, d.y) > 12) {
            candPress.moved = true;
          }
        },
        true,
      );

      window.addEventListener(
        'pointerup',
        function (e) {
          clearPressedAttrs();
          if (!candPress || (candPress.pointerId !== null && e && e.pointerId !== candPress.pointerId)) return;
          const p = candPress;
          candPress = null;
          if (!p.moved) {
            lastCandPickAt = performance.now();
            if (p.candIndex >= 0) pickCandidate(p.candIndex);
            else if (p.quickText) insertAtCaret(p.quickText);
            else if (p.rawPy) commitRawImeBuffer();
            return;
          }
          flushDeferredIme();
        },
        true,
      );

      window.addEventListener(
        'pointercancel',
        function (e) {
          clearPressedAttrs();
          if (candPress && (candPress.pointerId === null || !e || e.pointerId === candPress.pointerId)) {
            candPress = null;
            flushDeferredIme();
          }
        },
        true,
      );

      // Synthetic / keyboard click fallback (skipped if pointerup already handled the tap)
      imeEl.addEventListener('contextmenu', blockNativeContextMenu, { capture: true });
      imeEl.addEventListener('auxclick', blockNativeContextMenu, { capture: true });
      imeEl.addEventListener('click', function (e) {
        if (isNonPrimaryButton(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (performance.now() - lastCandPickAt < 350) {
          e.stopPropagation();
          return;
        }
        const candBtn = e.target.closest('[data-ime-cand]');
        if (candBtn) {
          e.stopPropagation();
          pickCandidate(Number(candBtn.getAttribute('data-ime-cand') || 0));
          return;
        }
        const quickBtn = e.target.closest('[data-ime-quick]');
        if (quickBtn) {
          e.stopPropagation();
          const q = quickBtn.getAttribute('data-ime-quick') || '';
          insertAtCaret(q);
          return;
        }
        const rawBadge = e.target.closest('[data-ime-raw]');
        if (rawBadge) {
          e.stopPropagation();
          commitRawImeBuffer();
        }
      });

      document.body.appendChild(imeEl);
    }
  }

  function hasWorkbenchPanel() {
    return Boolean(document.querySelector('.split.has-panel > .panel, .v2-shell .v2-workbench'));
  }

  function isSettingsSurface() {
    const hash = location.hash.replace(/^#/, '');
    return Boolean(hash && hash !== 'home' && !hash.startsWith('chat-'));
  }

  function goBackFromSettings() {
    try {
      if (typeof A === 'object' && A && typeof A.go === 'function') {
        A.go({ page: 'chat' });
      } else if (location.hash) {
        location.hash = '';
      }
    } catch {
      /* navigation is best effort */
    }
    setTimeout(syncAll, 250);
  }

  function enterFullscreen() {
    if (document.fullscreenElement) return;
    const root = document.documentElement;
    const request = root.requestFullscreen || root.webkitRequestFullscreen || root.msRequestFullscreen;
    if (typeof request !== 'function') return;
    try {
      const result = request.call(root);
      if (result && typeof result.catch === 'function') result.catch(function () {});
    } catch {
      /* the browser may reject fullscreen outside a user gesture */
    }
  }

  function exitFullscreen() {
    if (!document.fullscreenElement) return;
    const exit = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
    if (typeof exit !== 'function') return;
    try {
      const result = exit.call(document);
      if (result && typeof result.catch === 'function') result.catch(function () {});
    } catch {
      /* ignore */
    }
  }

  function settleMobileView(rot, source) {
    enterFullscreen();
    const maximizeWindow = function () {
      void smartImeRpc('maximize-window', { title: currentPageTitle() }).catch(function () {
        /* host may be unavailable; fullscreen is still attempted */
      });
    };
    maximizeWindow();
    if (source === 'auto') {
      setTimeout(function () {
        if (autoState.phase !== 'active' || state.rot === 'off') return;
        maximizeWindow();
      }, 1500);
    }
    state.navOpen = false;
    state.panelOpen = false;
    state.phrasesOpen = false;
    state.manualKbdLift = false;
    if (source !== 'auto') {
      state.imeOpen = false;
      state.imeBuffer = '';
      state.imeDisplayPy = '';
      state.imeCandidates = [];
    }
    setRot(rot, { source: source === 'auto' ? 'auto' : 'manual' });
    try {
      window.scrollTo(0, 0);
    } catch {
      /* ignore */
    }
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    setTimeout(function () {
      try {
        window.scrollTo(0, 0);
      } catch {
        /* ignore */
      }
      syncAll();
    }, 50);
    setTimeout(syncAll, 350);
    setTimeout(syncAll, 1200);
  }

  async function resetMobileView() {
    const viewport = window.visualViewport;
    if (viewport && Math.abs(Number(viewport.scale) - 1) > 0.02) {
      autoState.lastLandscapeRot = 'ccw';
      saveAutoState();
      try {
        sessionStorage.setItem(SESSION_ROT_KEY, 'ccw');
      } catch {
        /* ignore quota */
      }
      const maximize = smartImeRpc('maximize-window', { title: currentPageTitle() }).catch(function () {});
      await Promise.race([maximize, new Promise(function (resolve) { setTimeout(resolve, 500); })]);
      try {
        location.reload();
        return;
      } catch {
        /* fall through to the soft reset */
      }
    }
    autoState.lastLandscapeRot = 'ccw';
    if (autoState.phase === 'active') saveAutoState();
    settleMobileView('ccw', 'manual');
  }

  function renderBar() {
    if (!barEl) return;
    const rotateOn = state.rot === 'cw' || state.rot === 'ccw' ? '1' : '0';
    const rotateIcon = state.rot === 'ccw' ? '↺' : '↻';
    let html = '<div class="uu-remote-bar-row"><div class="uu-remote-bar-scroll">';
    if (isSettingsSurface()) {
      html +=
        '<button type="button" class="uu-remote-chip" data-uu-cmd="back" title="返回" aria-label="返回">‹</button>';
    }
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="nav" data-on="' +
      (state.navOpen ? '1' : '0') +
      '">☰会话</button>';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="rotate90" data-on="' +
      rotateOn +
      '" title="旋转" aria-label="旋转">' +
      rotateIcon +
      '</button>';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="panel" data-on="' +
      (state.panelOpen ? '1' : '0') +
      '">' +
      (state.panelOpen ? '回对话' : '工作台') +
      '</button>';
    html +=
      '<button type="button" class="uu-remote-chip" data-uu-cmd="reset" title="复位">复位</button>';
    html += '</div>';
    html += '<button type="button" class="uu-remote-chip" data-uu-cmd="off" data-tone="exit">✕桌面</button>';
    html += '</div>';

    html += '<div class="uu-remote-phrases">';
    if (state.draftReadyToSend) {
      html += '<button type="button" class="uu-remote-phrase-btn" data-uu-cmd="phrase-send" data-send="1">立即发送 ↵</button>';
    }
    for (let i = 0; i < QUICK_PHRASES.length; i++) {
      const p = escapeHtml(QUICK_PHRASES[i]);
      html +=
        '<button type="button" class="uu-remote-phrase-btn" data-uu-cmd="phrase-fill" data-phrase="' +
        p +
        '">' +
        p +
        '</button>';
    }
    html += '</div>';
    barEl.innerHTML = html;
  }

  function teardownDomAndAttrs() {
    clearBackspaceTimers();
    const root = document.documentElement;
    root.removeAttribute('data-uu-mobile');
    root.removeAttribute('data-uu-rot');
    root.removeAttribute('data-uu-ime-open');
    root.removeAttribute('data-uu-kbd-lift');
    root.removeAttribute('data-uu-phrases');
    root.removeAttribute('data-uu-panel');
    root.removeAttribute('data-uu-nav-open');
    root.removeAttribute('data-uu-dragging');
    root.style.removeProperty('--uu-vw');
    root.style.removeProperty('--uu-vh');
    root.style.removeProperty('--uu-scale');
    root.style.removeProperty('--uu-chrome-h');
    root.style.removeProperty('--uu-ime-h');
    root.style.removeProperty('--uu-transform');
    if (barEl) {
      barEl.remove();
      barEl = null;
    }
    if (scrimEl) {
      scrimEl.remove();
      scrimEl = null;
    }
    if (imeEl) {
      imeEl.remove();
      imeEl = null;
    }
  }

  function syncAll() {
    if (!isPluginEnabled()) {
      cancelInertia();
      teardownDomAndAttrs();
      return;
    }
    ensureDom();
    const root = document.documentElement;
    if (state.rot === 'off') {
      root.removeAttribute('data-uu-mobile');
      root.removeAttribute('data-uu-rot');
      root.removeAttribute('data-uu-ime-open');
      root.removeAttribute('data-uu-kbd-lift');
      root.removeAttribute('data-uu-phrases');
      root.removeAttribute('data-uu-panel');
      root.removeAttribute('data-uu-nav-open');
      root.style.removeProperty('--uu-vw');
      root.style.removeProperty('--uu-vh');
      root.style.removeProperty('--uu-scale');
      root.style.removeProperty('--uu-transform');
      state.scale = 1;
      return;
    }

    const W = Math.max(320, window.innerWidth || 1280);
    const H = Math.max(320, window.innerHeight || 720);
    const targetW = state.widthPreset;
    const chromeH = state.phrasesOpen ? 72 : 38;
    let scale = 1;
    let logicalH = H;
    let transform = 'none';

    if (state.rot === 'cw') {
      scale = H / targetW;
      logicalH = W / scale;
      transform = 'translateX(' + W + 'px) rotate(90deg) scale(' + scale.toFixed(5) + ')';
    } else if (state.rot === 'ccw') {
      scale = H / targetW;
      logicalH = W / scale;
      transform = 'translateY(' + H + 'px) rotate(-90deg) scale(' + scale.toFixed(5) + ')';
    } else {
      const nativePortrait = H > W * 1.2;
      const targetH = nativePortrait
        ? Math.max(480, Math.round(targetW * (H / W)))
        : Math.min(920, Math.max(680, Math.round(targetW * 2.05)));
      scale = nativePortrait ? Math.min(W / targetW, H / targetH) : Math.min(1, H / targetH, W / targetW);
      logicalH = H / scale;
      transform = 'translateX(-50%) scale(' + scale.toFixed(5) + ')';
    }

    state.scale = scale;
    root.setAttribute('data-uu-mobile', '1');
    root.setAttribute('data-uu-rot', state.rot);
    root.style.setProperty('--uu-vw', targetW + 'px');
    root.style.setProperty('--uu-vh', logicalH.toFixed(2) + 'px');
    root.style.setProperty('--uu-scale', scale.toFixed(5));
    root.style.setProperty('--uu-chrome-h', chromeH + 'px');
    root.style.setProperty('--uu-transform', transform);

    if (state.imeOpen) root.setAttribute('data-uu-ime-open', '1');
    else root.removeAttribute('data-uu-ime-open');

    if (state.manualKbdLift && !state.imeOpen) root.setAttribute('data-uu-kbd-lift', '1');
    else root.removeAttribute('data-uu-kbd-lift');

    if (state.phrasesOpen) root.setAttribute('data-uu-phrases', '1');
    else root.removeAttribute('data-uu-phrases');

    if (state.panelOpen && hasWorkbenchPanel()) root.setAttribute('data-uu-panel', '1');
    else root.removeAttribute('data-uu-panel');

    renderBar();
    if (state.imeOpen) renderIme();
  }

  /* ── Rotation-Aware Finger Press-and-Drag Scroll + Inertia Engine ── */
  const drag = {
    active: false,
    engaged: false,
    pointerId: null,
    startTarget: null,
    scroller: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    lastTs: 0,
    vx: 0,
    vy: 0,
  };

  function cancelInertia() {
    if (rafInertia) {
      cancelAnimationFrame(rafInertia);
      rafInertia = 0;
    }
  }

  function screenDeltaToLocal(dx, dy) {
    const s = state.scale || 1;
    if (state.rot === 'cw') {
      return { x: dy / s, y: -dx / s };
    }
    if (state.rot === 'ccw') {
      return { x: -dy / s, y: dx / s };
    }
    return { x: dx / s, y: dy / s };
  }

  function canScrollAxis(el, axis, delta) {
    if (axis === 'y') {
      const range = el.scrollHeight - el.clientHeight;
      if (range <= 2) return false;
      if (!delta) return true;
      const cs = getComputedStyle(el);
      if (cs.flexDirection === 'column-reverse') {
        return delta > 0 ? el.scrollTop < -0.5 : el.scrollTop > -(range - 0.5);
      }
      return delta > 0 ? el.scrollTop < range - 0.5 : el.scrollTop > 0.5;
    }
    const rangeX = el.scrollWidth - el.clientWidth;
    if (rangeX <= 2) return false;
    if (!delta) return true;
    return delta > 0 ? el.scrollLeft < rangeX - 0.5 : el.scrollLeft > 0.5;
  }

  function isScrollableStyle(el, axis) {
    if (el.tagName === 'TEXTAREA') return axis === 'y';
    const cs = getComputedStyle(el);
    const ov = axis === 'y' ? cs.overflowY : cs.overflowX;
    return ov === 'auto' || ov === 'scroll' || ov === 'overlay';
  }

  function findScrollable(startEl, vdx, vdy) {
    if (!startEl || !startEl.closest) return null;
    if (startEl.closest('[data-uu-nodrag], .uu-ime-rows, input[type="range"]')) return null;
    // Never fall through from the IME candidate bar or top remote bar to #stream!
    const inChromeStrip = startEl.closest('.uu-ime-dock, .uu-remote-bar');
    if (inChromeStrip) {
      if (Math.abs(vdx) <= Math.abs(vdy)) return null;
      const strip = startEl.closest('.uu-ime-cands, .uu-remote-bar-scroll, .uu-remote-phrases');
      return strip && canScrollAxis(strip, 'x', 0) ? strip : null;
    }
    const preferY = Math.abs(vdy) >= Math.abs(vdx);
    const wantScrollTopDelta = -vdy;
    const wantScrollLeftDelta = -vdx;
    let fallback = null;

    for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
      if (preferY && isScrollableStyle(el, 'y') && canScrollAxis(el, 'y', 0)) {
        if (!fallback) fallback = el;
        if (canScrollAxis(el, 'y', wantScrollTopDelta)) return el;
      } else if (!preferY && isScrollableStyle(el, 'x') && canScrollAxis(el, 'x', 0)) {
        if (!fallback) fallback = el;
        if (canScrollAxis(el, 'x', wantScrollLeftDelta)) return el;
      }
    }
    if (fallback) return fallback;

    for (let el = startEl; el && el !== document.documentElement; el = el.parentElement) {
      if (isScrollableStyle(el, 'y') && canScrollAxis(el, 'y', 0)) return el;
      if (isScrollableStyle(el, 'x') && canScrollAxis(el, 'x', 0)) return el;
    }
    return document.querySelector('#stream, .stream, .nav-scroll, .scroll');
  }

  function applyScrollStep(scroller, stepX, stepY) {
    if (!scroller) return;
    scroller.scrollBy({ left: -stepX, top: -stepY, behavior: 'instant' });
  }

  function startInertia(scroller, vx, vy) {
    cancelInertia();
    if (!scroller || Math.hypot(vx, vy) < 0.12) return;
    let curVx = Math.max(-3.2, Math.min(3.2, vx)) * 16;
    let curVy = Math.max(-3.2, Math.min(3.2, vy)) * 16;

    function tick() {
      if (!scroller.isConnected || Math.hypot(curVx, curVy) < 0.4) {
        rafInertia = 0;
        return;
      }
      applyScrollStep(scroller, curVx, curVy);
      curVx *= 0.92;
      curVy *= 0.92;
      rafInertia = requestAnimationFrame(tick);
    }
    rafInertia = requestAnimationFrame(tick);
  }

  window.addEventListener(
    'pointerdown',
    function (e) {
      if (state.rot === 'off' || !isPluginEnabled()) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const target = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
      if (!target) return;

      // Auto-hide built-in keyboard when user taps chat stream / header outside composer & keyboard!
      const inImeDock = target.closest('.uu-ime-dock');
      const keepImeOpen = target.closest(
        '.uu-ime-dock, .uu-remote-bar, .composer, .composer-wrap, [data-key="composer"], .pop-host[data-pop="chat.pop"], input, textarea',
      );
      if (inImeDock) {
        clearImeCloseTimer();
        // Candidate pills must reach the custom horizontal drag engine below.
        // Rows, the hide button and the raw-pinyin badge stay tap-only.
        if (target.closest('.uu-ime-rows, .uu-ime-hide-btn, .uu-ime-py-badge')) return;
      }
      if (keepImeOpen) clearImeCloseTimer();
      if (state.imeOpen && !keepImeOpen) {
        // The keyboard may sit a couple of pixels inside its hit rect during
        // fast taps; do not tear it down for a near-miss.
        if (isPointInImeHitSlop(e)) {
          clearImeCloseTimer();
          swallowClickUntil = performance.now() + 360;
          return;
        }
        scheduleImeClose();
        return;
      }
      cancelInertia();
      drag.active = true;
      drag.engaged = false;
      drag.pointerId = e.pointerId;
      drag.startTarget = target;
      drag.scroller = null;
      drag.startX = e.clientX;
      drag.startY = e.clientY;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.lastTs = performance.now();
      drag.vx = 0;
      drag.vy = 0;
    },
    true,
  );

  window.addEventListener(
    'pointermove',
    function (e) {
      if (!drag.active || e.pointerId !== drag.pointerId) return;
      const totalLocal = screenDeltaToLocal(e.clientX - drag.startX, e.clientY - drag.startY);
      if (!drag.engaged) {
        const minDrag = drag.startTarget && drag.startTarget.closest && drag.startTarget.closest('.uu-ime-dock, .uu-remote-bar') ? 12 : 6.5;
        if (Math.hypot(totalLocal.x, totalLocal.y) < minDrag) return;
        drag.scroller = findScrollable(drag.startTarget, totalLocal.x, totalLocal.y);
        if (!drag.scroller) {
          drag.active = false;
          return;
        }
        drag.engaged = true;
        drag.lastX = e.clientX;
        drag.lastY = e.clientY;
        drag.lastTs = performance.now();
        document.documentElement.setAttribute('data-uu-dragging', '1');
        try {
          const sel = window.getSelection && window.getSelection();
          if (sel && sel.removeAllRanges && drag.scroller.tagName !== 'TEXTAREA') sel.removeAllRanges();
        } catch {
          /* ignore */
        }
      }

      const now = performance.now();
      const dt = Math.max(4, now - drag.lastTs);
      const stepLocal = screenDeltaToLocal(e.clientX - drag.lastX, e.clientY - drag.lastY);
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.lastTs = now;
      drag.vx = 0.65 * (stepLocal.x / dt) + 0.35 * drag.vx;
      drag.vy = 0.65 * (stepLocal.y / dt) + 0.35 * drag.vy;

      applyScrollStep(drag.scroller, stepLocal.x, stepLocal.y);
      e.preventDefault();
    },
    { capture: true, passive: false },
  );

  function finishPointer(e) {
    if (!drag.active || (e && drag.pointerId !== null && e.pointerId !== drag.pointerId)) return;
    const wasEngaged = drag.engaged;
    const scroller = drag.scroller;
    const vx = drag.vx;
    const vy = drag.vy;
    drag.active = false;
    drag.engaged = false;
    drag.pointerId = null;
    drag.scroller = null;
    document.documentElement.removeAttribute('data-uu-dragging');

    if (wasEngaged) {
      swallowClickUntil = performance.now() + 260;
      startInertia(scroller, vx, vy);
    }
  }

  window.addEventListener('pointerup', endImeGesture, true);
  window.addEventListener('pointercancel', endImeGesture, true);
  window.addEventListener('pointerup', finishPointer, true);
  window.addEventListener('pointercancel', finishPointer, true);

  window.addEventListener(
    'click',
    function (e) {
      const clickTarget = e.target && e.target.nodeType === 1 ? e.target : null;
      if (
        lastImePointerAt &&
        performance.now() - lastImePointerAt < 360 &&
        clickTarget &&
        !clickTarget.closest('.uu-ime-dock, .uu-remote-bar')
      ) {
        lastImePointerAt = 0;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (performance.now() < swallowClickUntil) {
        swallowClickUntil = 0;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // Also open built-in keyboard when tapping an already-focused input!
      if (state.rot !== 'off' && isPluginEnabled()) {
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (t && isEditableTextInput(t)) {
          activeInputEl = t;
          openImeKeyboard(false);
        }
        const sendBtn = t && t.closest ? t.closest('[data-act="send"]') : null;
        if (sendBtn && sendBtn.closest('.composer, .composer-wrap, [data-key="composer"]')) {
          setTimeout(closeImeKeyboard, 60);
        }
      }
      // Auto-close mobile nav drawer after selecting a conversation or route item
      if (state.rot !== 'off' && state.navOpen) {
        const t = e.target && e.target.closest ? e.target : null;
        if (
          t &&
          t.closest('.nav, .v2-sidebar') &&
          t.closest('button, a, [data-act="thread"], [data-act="threadOpen"], .nav-item, .v2-thread-row') &&
          !t.closest('[aria-expanded], summary, [data-act="menu"]')
        ) {
          setTimeout(function () {
            setAppNavOpen(false);
          }, 80);
        }
      }
    },
    true,
  );

  /* Remap mouse wheel axes when rotated 90° */
  window.addEventListener(
    'wheel',
    function (e) {
      if ((state.rot !== 'cw' && state.rot !== 'ccw') || !isPluginEnabled()) return;
      const target = e.target && e.target.nodeType === 1 ? e.target : null;
      const scroller = findScrollable(target, 0, -e.deltaY);
      if (!scroller) return;
      e.preventDefault();
      scroller.scrollBy({ left: e.deltaX, top: e.deltaY, behavior: 'instant' });
    },
    { capture: true, passive: false },
  );

  /* Auto-open Built-in Upright Pinyin Keyboard whenever an editable input is focused in mobile mode! */
  document.addEventListener(
    'focusin',
    function (e) {
      const t = e.target;
      if (!t || !isEditableTextInput(t)) return;
      activeInputEl = t;
      if (state.rot !== 'off' && isPluginEnabled()) {
        openImeKeyboard(false);
      }
    },
    true,
  );

  window.addEventListener('keydown', function (e) {
    if (e.altKey && e.shiftKey && (e.key === 'U' || e.key === 'u')) {
      e.preventDefault();
      setRot(state.rot === 'off' ? state.lastRot || 'cw' : 'off');
    }
  });

  window.addEventListener('message', function (e) {
    const data = e.data;
    if (!data || typeof data !== 'object' || data.type !== 'clowder:uu-remote:set-rot') return;
    if (typeof S === 'object' && S && S.popOn && S.popOn.uuRemote) {
      S.popOn.uuRemote = false;
      if (typeof render === 'function') render(true);
    }
    setRot(data.rot || 'cw');
  });

  window.addEventListener('resize', function () {
    if (state.rot !== 'off') syncAll();
  });

  window.addEventListener('hashchange', function () {
    if (state.rot !== 'off') syncAll();
  });
  window.addEventListener('popstate', function () {
    if (state.rot !== 'off') syncAll();
  });
  document.addEventListener('fullscreenchange', function () {
    if (state.rot !== 'off') syncAll();
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') void autoProbeCycle();
  });
  // Run after the host's document-level contextmenu handler so Clowder's own
  // [data-menu-decl] menus still open, but the browser's native back/reload menu
  // can never appear in the rotated mobile stage.
  window.addEventListener(
    'contextmenu',
    function (e) {
      if (state.rot !== 'off' && isPluginEnabled()) e.preventDefault();
    },
    false,
  );

  setInterval(function () {
    if (!isPluginEnabled()) {
      if (barEl || imeEl || document.documentElement.hasAttribute('data-uu-mobile')) {
        syncAll();
      }
      return;
    }
    if (!barEl || !barEl.isConnected || !imeEl || !imeEl.isConnected) {
      syncAll();
    }
  }, 1500);

  function toggleRot() {
    const next =
      state.rot === 'cw'
        ? 'ccw'
        : state.rot === 'ccw'
          ? 'cw'
          : state.lastRot === 'cw' || state.lastRot === 'ccw'
            ? state.lastRot
            : 'ccw';
    setRot(next);
  }

  function registerRailAction() {
    if (typeof A === 'object' && A) {
      A.uuRemoteToggleRot = function () {
        toggleRot();
        return true;
      };
    }
  }

  document.addEventListener(
    'click',
    function (event) {
      const target = event.target;
      const entry =
        target && target.closest
          ? target.closest('button.rail-btn[data-entry="plugin:official.uu-remote/uu-remote"]')
          : null;
      if (!entry) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleRot();
    },
    true,
  );
  registerRailAction();

  window.__CLOWDER_UU_REMOTE_CONSOLE__ = {
    probeDisplay: probeDisplay,
    setRot: setRot,
    openIme: function () {
      openImeKeyboard(true);
    },
    closeIme: closeImeKeyboard,
    getState: function () {
      return Object.assign({}, state);
    },
    getAutoState: function () {
      return {
        phase: autoState.phase,
        previousRot: autoState.previousRot,
        sessionKey: autoState.sessionKey,
        suppressedSessionKey: autoState.suppressedSessionKey,
        lastLandscapeRot: autoState.lastLandscapeRot,
        pendingRestore: autoState.pendingRestore,
        missCount: autoState.missCount,
        restoreOnSessionEnd: autoState.restoreOnSessionEnd,
      };
    },
    refresh: syncAll,
  };

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      function () {
        syncAll();
        startAutoProbe();
      },
      { once: true },
    );
  } else {
    syncAll();
    startAutoProbe();
  }
})();
