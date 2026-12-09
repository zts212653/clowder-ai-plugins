// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { pluginHostFrame } from '../plugin-frame-bridge.js';

const hostOrigin = 'https://cafe.example.test';
const nonce = 'f61ce959-7916-4d7f-aaaa-bbbbbbbbbbbb';

afterEach(() => {
  history.replaceState(null, '', '/');
  window.name = '';
  vi.unstubAllGlobals();
});

it('accepts palette switches only from the matching Host, frame and nonce', () => {
  history.replaceState(null, '', '/?hostOrigin=' + encodeURIComponent(hostOrigin));
  window.name = nonce;
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('parent', parent);
  vi.stubGlobal('CSS', { supports: () => true });
  const root = document.createElement('div');
  const stop = pluginHostFrame()?.tokens(root);
  expect(parent.postMessage).toHaveBeenCalledWith({ channel: 'clowder-plugin-ui/v1', nonce, type: 'ready' }, hostOrigin);

  function receive(style: Record<string, string>, mode: string, origin = hostOrigin, source = parent, id = nonce) {
    window.dispatchEvent(new MessageEvent('message', { origin, source: source as unknown as Window, data: {
      channel: 'clowder-plugin-ui/v1', type: 'host-tokens', nonce: id, mode, tokens: style,
    } }));
  }
  receive({ '--bg-page': '#ffffff', '--accent': '#151515' }, 'light');
  expect(root.style.getPropertyValue('--bg-page')).toBe('#ffffff');
  expect(root.style.getPropertyValue('--accent')).toBe('#151515');
  receive({ '--bg-page': '#fff8f0', '--accent': 'oklch(0.55 0.12 40)' }, 'light');
  expect(root.style.getPropertyValue('--bg-page')).toBe('#fff8f0');
  expect(root.style.getPropertyValue('--accent')).toBe('oklch(0.55 0.12 40)');
  receive({ '--bg-page': '#111' }, 'dark', 'https://another.example.test');
  receive({ '--bg-page': '#111' }, 'dark', hostOrigin, { postMessage: vi.fn() });
  receive({ '--bg-page': '#111' }, 'dark', hostOrigin, parent, 'wrong-nonce');
  expect(root.dataset.theme).toBe('light');
  receive({
    '--bg-page': '#18181b', '--accent': '#fff; background: red', '--bg-nav': 'url(https://example.test)',
    '--font-text': 'Inter, "Microsoft YaHei", 微软雅黑, sans-serif', '--unknown': 'red',
  }, 'dark');
  expect(root.dataset.theme).toBe('dark');
  expect(root.style.getPropertyValue('--bg-page')).toBe('#18181b');
  expect(root.style.getPropertyValue('--accent')).toBe('');
  expect(root.style.getPropertyValue('--bg-nav')).toBe('');
  expect(root.style.getPropertyValue('--font-text')).toBe('Inter, sans-serif');
  expect(root.style.getPropertyValue('--unknown')).toBe('');
  stop?.();
});

it('relays computed Host tokens only to the active frame at its exact origin', () => {
  const script = readFileSync(new URL('../../../console/components/host-tokens.js', import.meta.url), 'utf8');
  const serviceOrigin = 'https://collective.example.test';
  const receiver = { postMessage: vi.fn() };
  const active = {
    name: nonce,
    src: `${serviceOrigin}/?hostOrigin=${encodeURIComponent(hostOrigin)}&view=v1`,
    contentWindow: receiver,
    hasAttribute: () => false,
  };
  const mismatched = { ...active, src: serviceOrigin + '/?hostOrigin=https://another.test', contentWindow: { postMessage: vi.fn() } };
  const documentElement = { dataset: { theme: 'light' } };
  const onMediaChange = vi.fn();
  let receive: (event: object) => void = () => {};
  let render = () => {};
  let css = { '--bg-page': '#fff', '--accent': '#121212', '--font-text': 'Inter, Microsoft YaHei, sans-serif' };
  runInNewContext(script, {
    URL, WeakMap,
    location: { origin: hostOrigin },
    document: {
      documentElement,
      querySelectorAll(selector: string) {
        expect(selector).toContain(':not([inert] *)');
        return [active, mismatched];
      },
    },
    getComputedStyle: () => ({ getPropertyValue: (name: keyof typeof css) => css[name] ?? '' }),
    matchMedia: () => ({ matches: false, addEventListener: onMediaChange }),
    onRender: (callback: () => void) => { render = callback; },
    MutationObserver: class { observe() {} },
    requestAnimationFrame: (callback: () => void) => callback(),
    window: { addEventListener: (_: string, callback: typeof receive) => { receive = callback; } },
  });
  expect(receiver.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'light', tokens: expect.objectContaining({ '--bg-page': '#fff', '--accent': '#121212', '--font-text': 'Inter, sans-serif' }),
  }), serviceOrigin);
  expect(mismatched.contentWindow.postMessage).not.toHaveBeenCalled();
  render();
  expect(receiver.postMessage).toHaveBeenCalledTimes(1);
  css = { ...css, '--bg-page': '#fff8f0', '--accent': '#a45339' };
  render();
  expect(receiver.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'light', tokens: expect.objectContaining({ '--bg-page': '#fff8f0', '--accent': '#a45339' }),
  }), serviceOrigin);
  documentElement.dataset.theme = 'dark';
  css = { ...css, '--bg-page': '#18181b' };
  render();
  expect(receiver.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    mode: 'dark', tokens: expect.objectContaining({ '--bg-page': '#18181b' }),
  }), serviceOrigin);
  const ready = { source: receiver, origin: serviceOrigin, data: { channel: 'clowder-plugin-ui/v1', type: 'ready', nonce } };
  receive({ ...ready, origin: 'https://wrong.example.test' });
  expect(receiver.postMessage).toHaveBeenCalledTimes(3);
  receive(ready);
  expect(receiver.postMessage).toHaveBeenCalledTimes(4);
});
