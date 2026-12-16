import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

test('feedback bridge emits ready and applies live host semantic tokens across light, DSH white, dark, and custom themes', async () => {
  const properties = new Map<string, string>();
  const style = {
    colorScheme: '',
    setProperty(name: string, value: string) {
      properties.set(name, value);
    },
  };
  const root = {
    dataset: {} as Record<string, string>,
    style,
  };
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];
  const parent = {
    postMessage(message: unknown, targetOrigin: string) {
      posted.push({ message, targetOrigin });
    },
  };
  const windowObj = {
    name: 'nonce-feedback-1',
    parent,
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
  };
  (windowObj as Record<string, unknown>).window = windowObj;

  const source = await readFile(new URL('../ui/bridge.js', import.meta.url), 'utf8');
  const context = createContext({
    window: windowObj,
    parent,
    document: { documentElement: root },
    Map,
    Set,
    Object,
    Error,
    setTimeout,
    clearTimeout,
  });
  runInContext(source.replace(/^import[^\n]+\n/gm, '').replace(/^export\s+/gm, ''), context);

  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { message: { channel: 'clowder-plugin-ui/v1', nonce: 'nonce-feedback-1', type: 'ready' }, targetOrigin: '*' },
  ]);

  const dispatch = (data: unknown, sourceWindow: unknown = parent) => {
    for (const handler of listeners.get('message') ?? []) {
      handler({ source: sourceWindow, data });
    }
  };

  // System warm theme
  dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-feedback-1',
    type: 'theme',
    theme: 'light',
    mode: 'light',
    tokens: {
      '--bg-page': '#f5f1ea',
      '--bg-group': '#fefaf3',
      '--fg': '#252421',
      '--fg-strong': '#000000',
      '--accent': '#a9624a',
      '--accent-hover': '#965038',
      '--accent-fg': '#924d35',
      '--font-text': '"Inter", "Microsoft YaHei", sans-serif',
    },
  });
  assert.equal(root.dataset.theme, 'light');
  assert.equal(style.colorScheme, 'light');
  assert.equal(properties.get('--feedback-canvas'), '#f5f1ea');
  assert.equal(properties.get('--feedback-surface'), '#fefaf3');
  assert.equal(properties.get('--feedback-accent'), '#a9624a');
  assert.equal(properties.get('--feedback-font'), '"Inter", sans-serif');

  // Switch live to DSH white theme (still light mode)
  dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-feedback-1',
    type: 'theme',
    theme: 'light',
    mode: 'light',
    tokens: {
      '--bg-page': '#ffffff',
      '--bg-group': '#ffffff',
      '--accent': '#0f1115',
      '--accent-hover': '#292929',
      '--accent-fg': '#4176e6',
    },
  });
  assert.equal(properties.get('--feedback-canvas'), '#ffffff');
  assert.equal(properties.get('--feedback-accent'), '#0f1115');
  assert.equal(properties.get('--feedback-accent-hover'), '#292929');
  assert.equal(properties.get('--feedback-accent-fg'), '#4176e6');

  // Switch live to dark mode
  dispatch({
    channel: 'clowder-plugin-ui/v1',
    nonce: 'nonce-feedback-1',
    type: 'theme',
    theme: 'dark',
    mode: 'dark',
    tokens: {
      '--bg-page': '#151517',
      '--bg-group': '#232324',
    },
  });
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(style.colorScheme, 'dark');
  assert.equal(properties.get('--feedback-canvas'), '#151517');
  assert.equal(properties.get('--feedback-surface'), '#232324');

  // Ignore spoofed source or wrong nonce
  dispatch({ channel: 'clowder-plugin-ui/v1', nonce: 'wrong', type: 'theme', mode: 'light', tokens: { '--bg-page': '#bad' } });
  dispatch({ channel: 'clowder-plugin-ui/v1', nonce: 'nonce-feedback-1', type: 'theme', mode: 'light', tokens: { '--bg-page': '#bad' } }, {});
  assert.equal(properties.get('--feedback-canvas'), '#151517');
});

test('built feedback panel HTML excludes Microsoft YaHei and hardcoded light-dark warm cream', async () => {
  const html = await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8');
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/i);
  assert.ok(styleMatch, 'panel.html must embed <style>');
  assert.doesNotMatch(styleMatch[1], /Microsoft YaHei|微软雅黑/iu);
  assert.doesNotMatch(html, /#fcf7f0|#fffbf6|#98563e/iu);
  assert.match(html, /--feedback-accent-fg/);
  assert.match(html, /--feedback-heading/);
});
