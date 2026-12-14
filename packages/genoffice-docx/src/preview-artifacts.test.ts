import assert from 'node:assert/strict';
import test from 'node:test';

import { assertPreviewModuleClosure, previewModuleReferences } from './artifact-policy.js';

const html = '<script type="module" src="./assets/index.js"></script>';
const index = 'import"./jsx-runtime.js";import"./pptx.js";export*from"./shared.js";';
const complete = new Map([
  ['index.html', html],
  ['assets/index.js', index],
  ['assets/jsx-runtime.js', 'export const jsx = 1;'],
  ['assets/pptx.js', 'import"./shared.js";export async function mountPptxPreview() {}'],
  ['assets/shared.js', 'export const shared = 1;'],
]);

test('accepts a packed preview whose dynamic PPTX chunk and its imports exist', () => {
  assert.doesNotThrow(() => assertPreviewModuleClosure('index.html', complete));
  assert.deepEqual(previewModuleReferences(index).sort(), ['./jsx-runtime.js', './pptx.js', './shared.js']);
});

test('rejects a preview that ships index.html but omits the dynamic PPTX chunk', () => {
  const missingPptx = new Map(complete);
  missingPptx.delete('assets/pptx.js');
  assert.throws(
    () => assertPreviewModuleClosure('index.html', missingPptx),
    /preview asset is missing: assets\/pptx\.js \(from assets\/index\.js\)/u,
  );
});

test('rejects a transitive chunk omitted from the package', () => {
  const missingShared = new Map(complete);
  missingShared.delete('assets/shared.js');
  assert.throws(() => assertPreviewModuleClosure('index.html', missingShared), /assets\/shared\.js/u);
});

test('rejects absolute, protocol and parent-escaping preview assets', () => {
  for (const bad of ['/assets/pptx.js', 'https://cdn.invalid/pptx.js']) {
    const files = new Map(complete);
    files.set('assets/index.js', `import"${bad}";`);
    assert.throws(() => assertPreviewModuleClosure('index.html', files), /not relative/u);
  }
  const escaping = new Map(complete);
  escaping.set('index.html', '<script type="module" src="../outside.js"></script>');
  assert.throws(() => assertPreviewModuleClosure('index.html', escaping), /escapes the package/u);
});

test('a missing entry document fails before any chunk walk', () => {
  assert.throws(
    () => assertPreviewModuleClosure('index.html', new Map()),
    /preview entry is missing: index\.html/u,
  );
});
