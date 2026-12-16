import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { parse } from 'yaml';
import { validateManifest } from '@clowder-ai/plugin-contract';
import {
  MEMORY_PROTOCOL_MAJOR,
  MEMORY_REQUIRED_OPERATIONS,
  MEMORY_STORAGE_FORMAT,
  isCompatibleDescriptor,
  parseDispatch,
} from '@clowder-ai/plugin-memory-contract';

const manifest = parse(await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8'));

test('the memory contract is usable without the F202 contract or SDK', async () => {
  // A consumer that only needs the wire shape must not have to load the plugin
  // ecosystem: this module is imported at the top of the file with no other deps.
  const descriptor = {
    protocolMajor: MEMORY_PROTOCOL_MAJOR,
    operations: [...MEMORY_REQUIRED_OPERATIONS],
    storageFormat: MEMORY_STORAGE_FORMAT,
  };
  assert.equal(isCompatibleDescriptor(descriptor), true);
  assert.deepEqual(parseDispatch({ operation: 'kv.list', input: { threadRef: 'default' } }), {
    operation: 'kv.list',
    input: { threadRef: 'default' },
  });
});

test('the packaged manifest and the built entrypoint agree on every declared coordinate', async () => {
  const validation = validateManifest(manifest);
  assert.equal(validation.valid, true, JSON.stringify(validation.errors));

  // The console is the host's file, in the package layout the Host actually reads.
  const pdl = parse(await readFile(new URL('../console/pdl.yaml', import.meta.url), 'utf8'));
  assert.equal(pdl.ns, 'memory');
  assert.equal(pdl.inserts[0].anchor, 'panel.tools');
  assert.equal(pdl.inserts.length, 1);
  const workbench = pdl.inserts[0];
  assert.equal(workbench.after, undefined, 'navigation must not depend on a sibling Host item');
  assert.deepEqual(workbench.commands, ['/remember', '/recall', '/evidence', '/approve', '/archive', '/reflect']);
  const labels = parse(await readFile(new URL('../console/i18n/zh.yaml', import.meta.url), 'utf8'));
  assert.equal(workbench.node.group, 'yn-home');
  assert.equal(workbench.node.title, 't:memory.title');
  assert.equal(workbench.node.description, 't:memory.description');
  assert.equal(labels.title, '记忆');
  assert.equal(labels.description, '事情、资料库与偏好');
  assert.equal(manifest.description.default, labels.description);
  const svg = await readFile(new URL('../assets/icon.svg', import.meta.url), 'utf8');
  assert.ok(pdl.icons[workbench.node.icon]);
  assert.ok(svg.includes(pdl.icons[workbench.node.icon]));
  const target = workbench.node.open;
  assert.equal(target.page, 'plug-memory');
  assert.equal(target.anchor, undefined, 'workbench slot owns the beside panel open target');
  const view = pdl.views[target.node];
  assert.equal(view.route, target.page);
  assert.equal(view.page, true);
  assert.deepEqual(view.panel, ['t:memory.title', 'plugin:official.memory/memory', '', 'yn-home', 't:memory.description']);
  assert.deepEqual(view.blocks, [{ type: 'component', use: 'plugin:official.memory/workspace' }]);
  const component = await readFile(new URL('../console/components/workspace.js', import.meta.url), 'utf8');
  assert.ok(component.includes('official-memory-workspace'));
  assert.deepEqual(pdl.templates.map((item: { slot: string }) => item.slot), ['chat.rich']);

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
    files: string[];
    exports: Record<string, unknown>;
  };
  const lock = JSON.parse(await readFile(new URL('../npm-shrinkwrap.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.ok(pkg.files.includes('console'), 'console must be packaged for the Host to read');
  assert.ok(pkg.files.includes('plugin.yaml'));
  assert.equal(pkg.exports['./manifest'], './plugin.yaml');

  // The built artifact the manifest points at is the one this package builds.
  const entrypoint = await import(new URL('../dist/plugin-entrypoint.js', import.meta.url).href);
  assert.equal(typeof (entrypoint.default as { create?: unknown }).create, 'function');
});
