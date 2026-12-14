import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const bridgeSource = await readFile(new URL('../ui/bridge.js', import.meta.url), 'utf8');
const style = await readFile(new URL('../dist/credential.css', import.meta.url), 'utf8');
const pageCss = await readFile(new URL('../ui/style.css', import.meta.url), 'utf8');
const panel = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');

function harness() {
  const properties = new Map();
  const root = {
    dataset: {},
    style: {
      colorScheme: '',
      setProperty(name, value) {
        properties.set(name, value);
      },
    },
  };
  const listeners = new Map();
  const posted = [];
  const parent = {
    postMessage(message, targetOrigin) {
      posted.push({ message, targetOrigin });
    },
  };
  const windowObj = {
    name: 'nonce-paas-1',
    parent,
    addEventListener(type, handler) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };
  windowObj.window = windowObj;
  runInContext(
    bridgeSource,
    createContext({
      window: windowObj,
      parent,
      document: { documentElement: root },
      Map,
      Object,
      Error,
      Promise,
      parseInt,
      setTimeout,
      clearTimeout,
    }),
  );
  return {
    properties,
    root,
    posted,
    dispatch(data) {
      for (const handler of listeners.get('message') ?? []) handler({ source: parent, data });
    },
  };
}

test('the panel announces ready and follows the Host live theme channel', () => {
  const h = harness();
  assert.deepEqual(JSON.parse(JSON.stringify(h.posted)), [{
    message: { channel: 'clowder-plugin-ui/v1', nonce: 'nonce-paas-1', type: 'ready' },
    targetOrigin: '*',
  }]);
  h.dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-paas-1',
    type: 'theme',
    mode: 'dark',
    theme: 'dark',
    tokens: {
      '--bg-page': '#171614',
      '--fg': '#f2eee8',
      '--bg-group': '#201e1b',
      '--line': '#3a352f',
      '--accent': '#cc785c',
      '--fg-on-accent': '#1a1917',
    },
  });
  assert.equal(h.root.dataset.theme, 'dark');
  assert.equal(h.properties.get('--paas-canvas'), '#171614');
  assert.equal(h.properties.get('--paas-ink'), '#f2eee8');
  assert.equal(h.properties.get('--paas-accent'), '#cc785c');

  h.dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-paas-1',
    type: 'theme',
    tokens: { '--bg-page': '#f5f1ea', '--fg': '#1e1b18' },
  });
  assert.equal(h.root.dataset.theme, 'light');
});

test('the built panel carries the theme bridge and no hard-coded white body background', () => {
  assert.match(panel, /clowder-plugin-ui\/v1/u);
  assert.match(panel, /--paas-canvas/u);
  assert.match(pageCss, /:root\[data-theme="dark"\]/u);
  assert.doesNotMatch(pageCss, /^\s*body\s*\{[^}]*background:\s*#fff/imu);
  // Credential output remains a deliberately light/warm standalone document.
  assert.match(style, /--paper:/u);
  assert.doesNotMatch(style, /prefers-color-scheme/u);
});
