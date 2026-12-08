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

test('both Host entrances resolve a standard dynamic frame and share an external handoff', async () => {
  const pdl = await readYaml('../../console/pdl.yaml');
  assert.deepEqual(pdl.inserts.map(({ anchor }) => anchor), ['rail.top', 'panel.tools']);
  assert.equal(pdl.inserts[0].node.open.as, 'cover');
  for (const { node } of pdl.inserts) {
    const view = pdl.views[node.open.node];
    assert.equal(view.blocks.find((block) => block.type === 'frame').src.request, 'client');
    const actions = view.blocks.find((block) => block.type === 'head').actions;
    assert.equal(actions.find((action) => action.type === 'button').act, 'openUrl');
    assert.equal(actions.find((action) => action.type === 'status').text, "$.portal.mcpStatus");
  }
  assert.equal(pdl.requests.client.query.hostOrigin, 'host.origin');
});
