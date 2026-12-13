import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertPackEntries,
  injectHostPolicy,
  sha256Sri,
} from './artifact-policy.js';

test('injects CSP, AI-off bootstrap, and the Host bridge before upstream renderer code', () => {
  const html = `<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self' ws://localhost:*">
    <script type="module" src="./assets/index-abc.js"></script>
  </head><body><div id="root"></div></body></html>`;
  const hardened = injectHostPolicy(html, {
    bridgePath: './host-bridge.js',
    policyCssPath: './host-policy.css',
  });
  assert.match(hardened, /connect-src 'none'/);
  assert.doesNotMatch(hardened, /connect-src 'self'/);
  assert.doesNotMatch(hardened, /frame-ancestors/);
  assert.equal(hardened.match(/Content-Security-Policy/g)?.length, 1);
  assert.ok(hardened.indexOf('host-policy.css') < hardened.indexOf('index-abc.js'));
  assert.ok(hardened.indexOf('host-bridge.js') < hardened.indexOf('index-abc.js'));
});

test('pack scan rejects Electron, source trees, enterprise code, and credentials', () => {
  assert.doesNotThrow(() =>
    assertPackEntries([
      'package/plugin.yaml',
      'package/renderer/index.html',
      'package/renderer/assets/index.js',
      'package/NOTICE',
    ]),
  );
  for (const forbidden of [
    'package/renderer/preload/index.js',
    'package/renderer/main/index.js',
    'package/node_modules/electron/index.js',
    'package/ee/private.js',
    'package/.env',
    'package/upstream-source/apps/docs/App.tsx',
  ]) {
    assert.throws(() => assertPackEntries([forbidden]), /forbidden pack entry/i, forbidden);
  }
});

test('surface integrity uses standard sha256 SRI', () => {
  assert.equal(
    sha256Sri(Buffer.from('renderer')),
    'sha256-a9UrIE9bTP+yZ1l/N9D6YrriKTQTlN/sDl1CQ52Lciw=',
  );
});

test('PDF preview pairs the compatibility bundles for the desktop Chromium runtime', async () => {
  const root = join(import.meta.dirname, '..');
  const renderer = await readFile(join(root, 'preview', 'pdf.ts'), 'utf8');
  const build = await readFile(join(root, 'scripts', 'build-preview-renderer.mjs'), 'utf8');
  assert.match(renderer, /import \* as pdfjs from 'pdfjs-dist\/legacy\/build\/pdf\.mjs'/);
  assert.match(build, /'pdfjs-dist', 'legacy', 'build', 'pdf\.worker\.min\.mjs'/);
});

test('renderer build uses frozen local Vite and cannot fall back to online npm exec', async () => {
  const script = await readFile(join(import.meta.dirname, '..', 'scripts', 'build-renderer.mjs'), 'utf8');
  const compliance = await readFile(
    join(import.meta.dirname, '..', 'scripts', 'generate-renderer-compliance.mjs'),
    'utf8',
  );
  const packGate = await readFile(join(import.meta.dirname, '..', 'scripts', 'assert-pack-ready.mjs'), 'utf8');
  const previewBuild = await readFile(
    join(import.meta.dirname, '..', 'scripts', 'build-preview-renderer.mjs'),
    'utf8',
  );
  assert.match(script, /'ci', '--ignore-scripts', '--include=dev'/);
  assert.match(script, /'node_modules', 'vite', 'bin', 'vite\.js'/);
  assert.match(script, /process\.execPath,\s*\[viteBinary, 'build'/);
  assert.match(script, /'--base', '\.\/'/);
  assert.match(script, /'--sourcemap'/);
  assert.match(script, /generate-renderer-compliance\.mjs/);
  assert.match(compliance, /bundledPackagesFromSourceMaps/);
  assert.match(compliance, /bundledFontNoticeLabels/);
  assert.match(compliance, /packageVerificationCodeValue/);
  assert.match(compliance, /relationshipType: 'DEPENDS_ON'/);
  assert.match(packGate, /THIRD-PARTY-NOTICES\.txt/);
  assert.match(packGate, /SBOM\.spdx\.json/);
  assert.match(packGate, /electron\|chromium/i);
  assert.match(packGate, /assertPreviewModuleClosure\('index\.html', previewSources\)/);
  assert.match(packGate, /\['docx', 'pdf', 'pptx', 'xlsx'\]/);
  assert.match(previewBuild, /assertPreviewModuleClosure\('index\.html', builtSources\)/);
  const npmCommand = await readFile(join(import.meta.dirname, '..', 'scripts', 'npm-command.mjs'), 'utf8');
  assert.match(npmCommand, /'node_modules', 'npm', 'bin', 'npm-cli\.js'/);
  assert.match(packGate, /execFileSync\(npmCommand, \[\.\.\.npmArgs, 'pack'/);
  assert.match(packGate, /'pack'/);
  assert.match(packGate, /'--dry-run'/);
  assert.match(packGate, /'--ignore-scripts'/);
  assert.match(packGate, /packEntries/);
  assert.doesNotMatch(script, /'npm',[\s\S]*'exec'/);
});
