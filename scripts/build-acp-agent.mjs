import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';

const result = await build({
  entryPoints: ['src/index.mjs'],
  outfile: 'dist/entrypoint.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  metafile: true,
  write: false,
});
assert.equal(result.outputFiles.length, 1);
for (const output of Object.values(result.metafile.outputs)) {
  assert.ok(output.imports.every(({ external, path }) => external && isBuiltin(path)),
    'The agent plugin entrypoint may only import Node builtins from outside the bundle');
}
await mkdir('dist', { recursive: true });
await writeFile(result.outputFiles[0].path, result.outputFiles[0].contents);
