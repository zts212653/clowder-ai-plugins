import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('the one-use navigation is rendered as a direct frame without Host island cloning', async () => {
  const components = {};
  const file = await readFile(new URL('../console/components/frame.js', import.meta.url), 'utf8');
  runInNewContext(file, {
    PDL_COMPONENTS: components,
    pvDeep: (props) => props,
    h: (value) => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;'),
  });
  const markup = components['plugin:local.heinote/frame']({
    src: 'https://example.com/session?t=one-use',
    title: 'HeiNote "Workbench"',
  });
  assert.match(markup, /^<iframe /);
  assert.match(markup, /src="https:\/\/example.com\/session\?t=one-use"/);
  assert.match(markup, /title="HeiNote &quot;Workbench&quot;"/);
  assert.match(markup, /referrerpolicy="origin"/);
  assert.doesNotMatch(markup, /data-island|iframe.*srcdoc/);
});
