import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import plugin from '../dist/index.js';

const owner = (operation: 'read' | 'write') => ({
  kind: 'owner-http-request' as const,
  userId: 'owner',
  pluginInstanceId: 'fixture',
  operation,
  assertCurrent: async () => {},
});

async function start() {
  return plugin.create().start({ pluginInstanceId: 'fixture', log: () => {} });
}

test('serves the built read-only page only to its owner', async () => {
  const active = await start();
  const page = await active.actions['storage-governance.panel'](
    { request: { method: 'GET', path: 'panel' } },
    undefined,
    owner('read'),
  );
  assert.equal(page.status, 200);
  assert.match(page.body, /存储空间治理/u);
  const dialogs = page.body.match(/<dialog\b[^>]*>[\s\S]*?<\/dialog>/giu) ?? [];
  assert.equal(dialogs.length, 2);
  for (const dialog of dialogs) {
    assert.doesNotMatch(dialog, /\bautofocus\b/iu);
    assert.match(dialog.match(/<button\b[^>]*>/iu)?.[0] ?? '', /value="cancel"/u);
  }
  assert.match(page.body, /clowder-plugin-ui\/v1/u);
  assert.doesNotMatch(page.body, /<script[^>]+src=/iu);
  assert.doesNotMatch(page.body, /https?:\/\/(?!127\.0\.0\.1)/iu);

  const rejected = await active.actions['storage-governance.panel'](
    { request: { method: 'GET', path: 'panel' } },
    undefined,
    { ...owner('read'), pluginInstanceId: 'other' },
  );
  assert.equal(rejected.status, 403);
});

test('reports the missing Host capability instead of guessing paths', async () => {
  const active = await start();
  const response = await active.actions['storage-governance.scan'](
    { request: { method: 'POST', path: 'scan', query: {} } },
    undefined,
    owner('write'),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { state: 'error', error: 'host-capability-unavailable' });
});

test('the built page stays a single self-contained document', async () => {
  const html = await readFile(new URL('../dist/page.html', import.meta.url), 'utf8');
  assert.match(html, /<style>/u);
  assert.match(html, /id="scan-btn"/u);
  assert.match(html, /id="files-table"/u);
});

test('built Plan C page exposes three governance tabs in one drawer', async () => {
  const html = await readFile(new URL('../dist/page.html', import.meta.url), 'utf8');
  assert.match(html, /id="governance-drawer"/u);
  for (const tab of ['policy', 'isolation', 'conversations']) {
    assert.ok(html.includes(`data-governance-tab="${tab}"`));
    assert.ok(html.includes(`data-governance-panel="${tab}"`));
    assert.ok(html.includes(`id="governance-panel-${tab}"`));
  }
  assert.doesNotMatch(html, /<details[^>]+id="(?:retention|worktree-policy|conversation-archives|conversation-trash)"/u);
  assert.doesNotMatch(html, /Microsoft YaHei|微软雅黑/iu);
});

test('bridge emits ready, handles unified clowder-plugin-ui/v1 and legacy themes, and removes hardcoded literals outside :root', async () => {
  const css = await readFile(new URL('../ui/style.css', import.meta.url), 'utf8');
  const afterRoot = css.split('\n').slice(39).join('\n');
  assert.doesNotMatch(afterRoot, /#ffffff|rgb\(15 17 21/iu);

  const properties = new Map<string, string>();
  const root = {
    dataset: {} as Record<string, string>,
    style: {
      colorScheme: '',
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
    },
  };
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];
  const parent = {
    postMessage(message: unknown, targetOrigin: string) {
      posted.push({ message, targetOrigin });
    },
  };
  const windowObj: Record<string, unknown> = {
    name: 'nonce-sg-1',
    parent,
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };
  windowObj.window = windowObj;

  const source = await readFile(new URL('../ui/bridge.js', import.meta.url), 'utf8');
  runInContext(
    source,
    createContext({
      window: windowObj,
      parent,
      document: {
        documentElement: root,
        getElementById: () => ({ open: false, showModal() {}, close() {} }),
        querySelectorAll: () => [],
      },
      Map,
      Object,
      Error,
      Promise,
      setTimeout,
      clearTimeout,
    }),
  );

  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { message: { channel: 'clowder-plugin-ui/v1', nonce: 'nonce-sg-1', type: 'ready' }, targetOrigin: '*' },
  ]);

  const dispatch = (data: unknown) => {
    for (const handler of listeners.get('message') ?? []) handler({ source: parent, data });
  };

  dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-sg-1',
    type: 'theme',
    theme: 'light',
    mode: 'light',
    tokens: {
      '--bg-page': '#f5f1ea',
      '--bg-group': '#fefaf3',
      '--accent': '#a9624a',
      '--fg-on-accent': '#ffffff',
      '--bg-scrim': 'rgba(0, 0, 0, 0.28)',
      '--font-text': '"Inter", sans-serif',
    },
  });
  assert.equal(root.dataset.theme, 'light');
  assert.equal(properties.get('--canvas'), '#f5f1ea');
  assert.equal(properties.get('--primary'), '#a9624a');
  assert.equal(properties.get('--scrim'), 'rgba(0, 0, 0, 0.28)');
  assert.equal(properties.get('--sans'), '"Inter", sans-serif');

  dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-sg-1',
    type: 'theme',
    theme: 'light',
    mode: 'light',
    tokens: { '--bg-page': '#ffffff', '--accent': '#0f1115', '--accent-fg': '#4176e6' },
  });
  assert.equal(properties.get('--canvas'), '#ffffff');
  assert.equal(properties.get('--primary'), '#0f1115');
  assert.equal(properties.get('--info'), '#4176e6');

  dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-sg-1',
    type: 'theme',
    theme: 'dark',
    mode: 'dark',
    tokens: { '--bg-page': '#151517' },
  });
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(properties.get('--canvas'), '#151517');

  // Legacy message still works
  dispatch({
    type: 'storage-governance.theme',
    mode: 'light',
    colors: { '--canvas': '#f7f8f9' },
  });
  assert.equal(root.dataset.theme, 'light');
  assert.equal(properties.get('--canvas'), '#f7f8f9');

  // A legacy sender that omits the mode is still resolved from the canvas so
  // the iframe cannot stay light after a no-refresh dark switch (DEF-017).
  dispatch({
    type: 'storage-governance.theme',
    colors: { '--canvas': '#151517' },
  });
  assert.equal(root.dataset.theme, 'dark');
});

test('the themed frame subscribes to the Host live theme channel', async () => {
  const source = await readFile(new URL('../console/components/themed-frame.js', import.meta.url), 'utf8');
  assert.match(source, /on:\s*\{\s*message:\s*'pluginFrameMessage'\s*\}/u);
  assert.match(source, /key:\s*'storageGovernance\.page'/u);
  assert.match(source, /type:\s*'frame'/u);
});
