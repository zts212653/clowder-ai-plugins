(function () {
  'use strict';
  // The plugin serves this page with lang="en" when the Host's shell is in English (Accept-Language), and keeps
  // the original lang="zh-CN" otherwise. Read it once: the page keeps the language it opened with.
  var english = String(document.documentElement.lang || '').split('-')[0].toLowerCase() === 'en';
  var table = window.SGStrings[english ? 'en' : 'zh'];

  function has(key) {
    return Object.prototype.hasOwnProperty.call(table, key);
  }

  function t(key) {
    if (!has(key)) return key;
    var value = table[key];
    return typeof value === 'function' ? value.apply(null, Array.prototype.slice.call(arguments, 1)) : value;
  }

  // Label for a value the Host or scan reports, such as a category id. Unknown values show as reported.
  function label(prefix, id, fallback) {
    return has(prefix + id) ? t(prefix + id) : fallback === undefined ? id : fallback;
  }

  function translate(root) {
    root.querySelectorAll('[data-i18n]').forEach(function (node) {
      node.textContent = t(node.getAttribute('data-i18n'));
    });
    ['placeholder', 'aria-label'].forEach(function (attribute) {
      root.querySelectorAll('[data-i18n-' + attribute + ']').forEach(function (node) {
        node.setAttribute(attribute, t(node.getAttribute('data-i18n-' + attribute)));
      });
    });
  }

  if (english) translate(document);

  window.SGI18n = {
    lang: english ? 'en' : 'zh',
    locale: english ? 'en-US' : 'zh-CN',
    t: t,
    has: has,
    label: label,
  };
})();
