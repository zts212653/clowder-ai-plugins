import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('the Kimi workspace MCP exposes only reads of files in the admitted workspace', async (t) => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'kimi-workspace-read-')));
  const workspace = join(fixture, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'note.txt'), 'inside');
  await writeFile(join(fixture, 'note.txt'), 'outside');

  const client = new Client({ name: 'workspace-reader-fixture', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await rm(fixture, { recursive: true, force: true });
  });
  const reader = new URL('../src/kimi-workspace-mcp.ts', import.meta.url).href;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [
      '--input-type=module',
      '-e',
      `import { serveKimiWorkspaceRead } from ${JSON.stringify(reader)}; await serveKimiWorkspaceRead(process.argv[1]);`,
      workspace,
    ],
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), ['read_workspace_file']);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  const read = (path) => client.callTool({ name: 'read_workspace_file', arguments: { path } });
  assert.deepEqual((await read('note.txt')).content, [{ type: 'text', text: 'inside' }]);
  assert.equal((await read('../note.txt')).isError, true);
  assert.equal((await read(join(fixture, 'note.txt'))).isError, true);
  const write = await client.callTool({
    name: 'write_workspace_file',
    arguments: { path: 'note.txt', content: 'unexpected write' },
  });
  assert.equal(write.isError, true);
  assert.match(write.content[0].text, /Tool write_workspace_file not found/);
  assert.deepEqual((await read('note.txt')).content, [{ type: 'text', text: 'inside' }]);
});
