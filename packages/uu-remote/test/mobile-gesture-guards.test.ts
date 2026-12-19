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

test('candidate pills are allowed into the custom horizontal drag engine', () => {
  assert.match(
    js,
    /if \(inImeDock\) \{[\s\S]*?clearImeCloseTimer\(\);[\s\S]*?target\.closest\('\.uu-ime-rows, \.uu-ime-hide-btn, \.uu-ime-py-badge'\)[\s\S]*?return;/,
  );
  assert.match(css, /\.uu-ime-cands\s*\{[\s\S]*?overflow-x:\s*auto;/);
});

test('IME contextmenu is cancelled and non-primary pointers are ignored', () => {
  const start = js.indexOf('  function isNonPrimaryButton(event) {');
  const end = js.indexOf('\n  function ensureDom()', start);
  assert.ok(start > 0 && end > start);
  const helpers = new Function(`${js.slice(start, end)}\nreturn { isNonPrimaryButton, blockNativeContextMenu };`)();
  const contextmenu = {
    defaultPrevented: false,
    immediateStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      this.immediateStopped = true;
    },
  };
  helpers.blockNativeContextMenu(contextmenu);
  assert.equal(contextmenu.defaultPrevented, true);
  assert.equal(contextmenu.immediateStopped, true);
  assert.equal(helpers.isNonPrimaryButton({ button: 2 }), true);
  assert.equal(helpers.isNonPrimaryButton({ button: 1 }), true);
  assert.equal(helpers.isNonPrimaryButton({ button: 0 }), false);

  assert.match(js, /imeEl\.addEventListener\('contextmenu', blockNativeContextMenu, \{ capture: true \}\)/);
  assert.match(js, /imeEl\.addEventListener\('auxclick', blockNativeContextMenu, \{ capture: true \}\)/);
  assert.match(js, /barEl\.addEventListener\('contextmenu', blockNativeContextMenu, \{ capture: true \}\)/);
  assert.match(js, /barEl\.addEventListener\('auxclick', blockNativeContextMenu, \{ capture: true \}\)/);
  assert.match(js, /window\.addEventListener\(\s*'contextmenu',[\s\S]*?state\.rot !== 'off'[\s\S]*?preventDefault\(\)/);
  assert.match(css, /\.uu-ime-dock,\s*\.uu-ime-dock \*,\s*\.uu-remote-bar,\s*\.uu-remote-bar \*\s*\{[\s\S]*?touch-action:\s*none;/);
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

test('plugin detail pages keep long docs and option labels readable on phone widths', () => {
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.page:has\(\.pcf\) \.vw-split-r \.prose\.vw-md \{[\s\S]*?max-height: 360px;[\s\S]*?overflow-y: auto;/);
  assert.match(css, /html\[data-uu-mobile="1"\] \.page:has\(\.pcf\) \.vw-split-r \.prose\.vw-md \{[\s\S]*?max-height: 360px;/);
  assert.match(css, /\.vw-split-r \.field \.select-t \{[\s\S]*?white-space: normal;[\s\S]*?overflow: visible;[\s\S]*?text-overflow: clip;/);
  assert.match(css, /\.vw-split-r \.field \.select-sz \{ display: none; \}/);
});
