import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cssPath = fileURLToPath(
  new URL('../console/components/uu-remote.css', import.meta.url),
);
const css = readFileSync(cssPath, 'utf8');

test('0.1.9 maps UU chrome to the host PDL theme tokens', () => {
  assert.match(css, /--uu-bg-raised:\s*var\(--bg-raised/);
  assert.match(css, /--uu-bg-bar:\s*var\(--bg-nav/);
  assert.match(css, /--uu-fg:\s*var\(--fg-strong/);
  assert.match(css, /--uu-accent:\s*var\(--accent/);
  assert.match(css, /--uu-on-accent:\s*var\(--fg-on-accent/);
  assert.match(css, /--uu-accent-fg:\s*var\(--accent-fg/);
  assert.match(css, /--uu-ime-tray:\s*var\(--bg-rail/);
  assert.match(css, /--uu-key-bg:\s*var\(--uu-bg-raised/);
  assert.match(css, /--uu-line:\s*var\(--line/);
});

test('0.1.9 keeps rotation geometry independent from theme colors', () => {
  assert.match(css, /--uu-vw:\s*100vw/);
  assert.match(css, /--uu-vh:\s*100vh/);
  assert.match(css, /--uu-transform:\s*none/);
  assert.match(css, /transform:\s*var\(--uu-transform\)/);
});

test('0.1.9 component rules contain no bare color literals after the alias block', () => {
  // Launcher pill was removed; the rail icon owns rotation now.
  const componentStart = css.indexOf('/* Top portrait control bar');
  assert.ok(componentStart > 0);
  const components = css.slice(componentStart);
  assert.doesNotMatch(components, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(components, /rgba?\(/);
  assert.doesNotMatch(components, /#d97757/i);
});
