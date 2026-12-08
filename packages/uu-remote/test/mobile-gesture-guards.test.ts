import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync(new URL('../console/components/uu-remote.css', import.meta.url), 'utf8');
const js = readFileSync(new URL('../console/components/02-uu-remote.js', import.meta.url), 'utf8');

test('mobile stage blocks native edge-swipe and double-tap gestures', () => {
  assert.match(css, /html\[data-uu-mobile="1"\]\s*\{[\s\S]*?overscroll-behavior-x:\s*none\s*!important;/);
  assert.match(css, /html\[data-uu-mobile="1"\]\s*\{[\s\S]*?touch-action:\s*manipulation;/);
  assert.match(css, /\.uu-ime-rows\s*\{[\s\S]*?touch-action:\s*none;/);
  assert.match(css, /\.uu-ime-key\s*\{[\s\S]*?touch-action:\s*none;/);
  assert.match(css, /\.uu-ime-cands\s*\{[\s\S]*?touch-action:\s*none;/);
  assert.match(css, /\.uu-remote-bar\s*\{[\s\S]*?touch-action:\s*none;/);
});

test('IME blocks native touches without destroying the active DOM', () => {
  assert.match(js, /addEventListener\('touchstart', preventNativeImeGesture, \{ capture: true, passive: false \}\)/);
  assert.match(js, /addEventListener\('touchmove', preventNativeImeGesture, \{ capture: true, passive: false \}\)/);
  assert.match(js, /function renderIme\(preserveCandScroll\) \{\s*if \(!imeEl\) return;\s*if \(imeGestureActive\)/);
  assert.match(js, /function endImeGesture\(event\)/);
  assert.match(js, /function isPointInImeHitSlop\(event\)/);
  assert.match(js, /const slop = 18;/);
  assert.match(js, /setTimeout\(function \(\) \{\s*imeCloseTimer = 0;\s*closeImeKeyboard\(\);\s*\}, 220\)/);
  assert.match(js, /swallowClickUntil = performance.now\(\) \+ 360;/);
  assert.match(js, /performance\.now\(\) - lastImePointerAt < 360/);
});
