import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { validateManifest } from '@clowder-ai/plugin-contract';
import { parse } from 'yaml';

const readYaml = async (file) => parse(await readFile(new URL(file, import.meta.url), 'utf8'));

test('plugin declares a single shared secret and a live MCP contribution', async () => {
  const manifest = await readYaml('../../plugin.yaml');
  const result = validateManifest(manifest);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.deepEqual(manifest.configuration.filter((field) => field.kind === 'secret').map((field) => field.key), ['agentToken']);
  const contribution = manifest.contributions.find((row) => row.type === 'mcp');
  assert.deepEqual(contribution.runtime, { transport: 'stdio', entrypoint: 'dist/mcp/entrypoint.js' });
  assert.deepEqual(contribution.sharedFactory, { module: 'dist/mcp/shared.js', export: 'createRsiMcpServer' });
  assert.equal(manifest.contributions.some((row) => row.type === 'tool'), false);
});

test('Host entrances preserve main shell and use a separate live status source', async () => {
  const pdl = await readYaml('../../console/pdl.yaml');
  assert.deepEqual(pdl.inserts.map(({ anchor }) => anchor), ['rail.top', 'panel.tools', 'panel.tools']);
  assert.equal(pdl.inserts[0].node.open.anchor, 'main');
  assert.equal(pdl.inserts[0].node.open.as, 'cover');
  for (const { node } of pdl.inserts.slice(0, 2)) {
    const view = pdl.views[node.open.node];
    assert.equal(view.blocks.find((block) => block.type === 'frame').src.request, 'client');
    const actions = view.blocks.find((block) => block.type === 'head').actions;
    const button = actions.find((action) => action.type === 'button');
    assert.equal(button.act, 'open');
    assert.deepEqual(button.args, { node: 'rsiLab.tools', anchor: 'panel', as: 'beside' });
    assert.equal(actions.find((action) => action.type === 'status').text, '$.status.mcpStatus');
  }
  assert.equal(pdl.requests.client.query.hostOrigin, 'host.origin');
  assert.equal(pdl.requests.client.refreshMs, undefined);
  assert.deepEqual(pdl.requests.status, { method: 'GET', path: 'console/status', refreshMs: 5000 });
  assert.deepEqual(pdl.views['rsiLab.tools'].sources, { status: 'status' });
  assert.equal(pdl.requests.setup.query.setup, '1');
  assert.deepEqual(pdl.inserts[2].node.open, { node: 'rsiLab.tools', anchor: 'panel', as: 'beside' });
});
