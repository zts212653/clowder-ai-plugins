(function () {
  'use strict';
  var I = window.SGI18n;
  var channel = 'clowder-plugin-ui/v1';
  var nonce = window.name;
  var pending = new Map();
  var sequence = 0;

  function applyTheme(mode, colors) {
    var root = document.documentElement;
    if (mode !== 'light' && mode !== 'dark' && colors && typeof colors === 'object') {
      mode = inferMode(colors['--canvas']);
    }
    if (mode === 'light' || mode === 'dark') {
      root.dataset.theme = mode;
      root.style.colorScheme = mode;
    }
    if (!colors || typeof colors !== 'object' || Array.isArray(colors)) return;
    var style = root.style;
    Object.entries(colors).forEach(function (entry) {
      if (typeof entry[1] === 'string' && entry[1].trim()) {
        style.setProperty(entry[0], entry[1].trim());
      }
    });
  }

  function applyHostTokens(data) {
    var mode = data.mode === 'dark' || data.mode === 'light'
      ? data.mode
      : (data.theme === 'dark' || data.theme === 'light' ? data.theme : null);
    var tokens = data.tokens;
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
      applyTheme(mode, null);
      return;
    }
    var pick = function () {
      for (var i = 0; i < arguments.length; i += 1) {
        var val = tokens[arguments[i]];
        if (typeof val === 'string' && val.trim()) return val.trim();
      }
      return '';
    };
    var mapped = {
      '--canvas': pick('--bg-page'),
      '--surface-subtle': pick('--bg-nav'),
      '--surface-card': pick('--bg-group', '--bg-raised'),
      '--surface-field': pick('--bg-field'),
      '--surface-hover': pick('--bg-hover'),
      '--surface-selected': pick('--bg-selected'),
      '--scrim': pick('--bg-scrim'),
      '--shadow-raised': pick('--shadow-raised'),
      '--hairline': pick('--line'),
      '--hairline-strong': pick('--line-strong'),
      '--fg-strong': pick('--fg-strong'),
      '--body': pick('--fg', '--fg-strong'),
      '--muted': pick('--fg-muted'),
      '--primary': pick('--accent'),
      '--primary-active': pick('--accent-hover', '--accent'),
      '--primary-soft': pick('--accent-soft'),
      '--on-primary': pick('--fg-on-accent'),
      '--success': pick('--ok'),
      '--warning': pick('--warn'),
      '--critical': pick('--danger'),
      '--info': pick('--accent-fg', '--info', '--accent'),
      '--focus': pick('--focus', '--accent'),
      '--switch-on': pick('--switch-on', '--accent'),
      '--sans': pick('--font-text'),
      '--mono': pick('--font-mono'),
    };
    // A Host that only delivers tokens (no mode) still gets the right
    // `color-scheme`: infer it from the resolved page background. This keeps
    // native `light-dark()` values dark without waiting for a refresh.
    if (mode === null) mode = inferMode(mapped['--canvas']);
    applyTheme(mode, mapped);
  }

  function inferMode(color) {
    if (typeof color !== 'string') return null;
    var match = /^#([0-9a-f]{6})$/i.exec(color.trim());
    if (!match) return null;
    var value = parseInt(match[1], 16);
    var r = (value >> 16) & 0xff;
    var g = (value >> 8) & 0xff;
    var b = value & 0xff;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128 ? 'dark' : 'light';
  }

  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var data = event.data;
    if (data && data.type === 'storage-governance.theme') {
      applyTheme(data.mode, data.colors);
      return;
    }
    if (!data || data.channel !== channel || data.nonce !== nonce) return;
    if (data.type === 'theme') {
      applyHostTokens(data);
      return;
    }
    var request = pending.get(data.requestId);
    if (!request) return;
    pending.delete(data.requestId);
    clearTimeout(request.timer);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.result);
  });

  if (parent && parent !== window && typeof parent.postMessage === 'function') {
    parent.postMessage({ channel: channel, nonce: nonce, type: 'ready' }, '*');
  }

  function bridge(type, input) {
    var requestId = ++sequence;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        pending.delete(requestId);
        reject(new Error(I.t('bridge.timeout')));
      }, 185000);
      pending.set(requestId, { resolve: resolve, reject: reject, timer: timer });
      parent.postMessage(
        {
          channel: channel,
          nonce: nonce,
          requestId: requestId,
          type: type,
          ...(type === 'http' ? { request: input } : { value: input }),
        },
        '*',
      );
    });
  }

  async function request(method, path, body) {
    var response = await bridge('http', body === undefined ? { method: method, path: path } : { method: method, path: path, body: body });
    if (!response || response.status < 200 || response.status >= 300) {
      var payload = response && response.body;
      var message = payload && payload.error ? payload.error : I.t('bridge.failed');
      throw Object.assign(new Error(message), { code: payload && payload.code });
    }
    return response.body;
  }

  async function copy(value) {
    await bridge('clipboard.text', value);
  }

  function confirm(message) {
    var dialog = document.getElementById('storage-confirm');
    if (dialog.open) return Promise.resolve(false);
    dialog.returnValue = '';
    document.getElementById('storage-confirm-message').textContent = message;
    return new Promise(function (resolve) {
      dialog.addEventListener('close', function () {
        resolve(dialog.returnValue === 'confirm');
      }, { once: true });
      dialog.showModal();
    });
  }

  // The Host iframe allows scripts and blocks native form submission.
  function bindFormAction(form, action) {
    var button = form.querySelector('button');
    function run() {
      if (!button.disabled && form.reportValidity()) void action();
    }
    button.addEventListener('click', run);
    form.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' || event.isComposing || !(event.target instanceof HTMLInputElement)) return;
      event.preventDefault();
      run();
    });
  }

  document.querySelectorAll('#storage-confirm button, #retention-confirm button').forEach(function (button) {
    button.addEventListener('click', function () {
      button.closest('dialog').close(button.value);
    });
  });

  window.SGBridge = { request: request, copy: copy, confirm: confirm, bindFormAction: bindFormAction };
})();
