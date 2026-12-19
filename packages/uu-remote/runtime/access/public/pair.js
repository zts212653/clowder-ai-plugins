/* This page loads without any private console data. Never report or store the fragment. */
'use strict';
{
  const form = document.querySelector('#pair'),
    input = form.querySelector('#code');
  const error = form.querySelector('#error'),
    button = form.querySelector('button[type=submit]');
  const device = form.querySelector('#device');
  const key = form.querySelector('#key');
  key.required = form.dataset.key === 'true';
  form.querySelector('#extra').hidden = !key.required;
  const zh = navigator.language.startsWith('zh');
  if (!zh) {
    document.documentElement.lang = 'en';
    device.placeholder = 'My phone';
    for (const element of document.querySelectorAll('[data-en]')) element.textContent = element.dataset.en;
  }
  form.querySelector('#destination').textContent = location.origin;
  // Discard fragments from older links. Only the user can fill the code field.
  if (location.hash) history.replaceState(null, '', location.pathname);
  const install = form.querySelector('#install'),
    redeem = form.querySelector('#redeem');
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(navigator.userAgent);
  if (location.protocol === 'https:' && 'serviceWorker' in navigator)
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (location.protocol === 'https:' && (ios || android) && !standalone) {
    install.hidden = false;
    form.querySelector('#ios-steps').hidden = !ios;
    form.querySelector('#android-steps').hidden = ios;
    redeem.hidden = true;
    input.disabled = key.disabled = true;
    form.querySelector('#browser').onclick = () => {
      install.hidden = true;
      redeem.hidden = false;
      input.disabled = key.disabled = false;
    };
  }
  function clientId() {
    try {
      const storageKey = 'clowder.remote.clientId';
      const saved = localStorage.getItem(storageKey);
      if (saved && /^[a-z0-9_-]{8,64}$/i.test(saved)) return saved;
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const next = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(storageKey, next);
      return next;
    } catch {
      return '';
    }
  }
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (redeem.hidden || button.disabled) return;
    button.disabled = true;
    error.textContent = '';
    try {
      const cid = clientId();
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: input.value.trim().toUpperCase(),
          key: key.value,
          ...(device.value.trim() ? { name: device.value.trim() } : {}),
          ...(cid ? { clientId: cid } : {}),
        }),
      });
      if (res.ok) {
        input.value = '';
        key.value = '';
        location.replace('/');
        return;
      }
      error.textContent = zh ? error.dataset.invalidZh : error.dataset.invalidEn;
      input.select();
    } catch {
      error.textContent = zh ? error.dataset.offlineZh : error.dataset.offlineEn;
    }
    button.disabled = false;
  });
}
