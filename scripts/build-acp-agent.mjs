import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';

const additions = process.argv.includes('--native-helper') ? { 'native-helper': 'src/native-helper.mjs' } : {};
const result = await build({
  entryPoints: { entrypoint: 'src/index.mjs', ...additions },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  metafile: true,
  write: false,
});
for (const output of Object.values(result.metafile.outputs)) {
  assert.ok(output.imports.every(({ external, path }) => external && isBuiltin(path)),
    'The agent plugin entrypoint may only import Node builtins from outside the bundle');
}
await mkdir('dist', { recursive: true });
await Promise.all(result.outputFiles.map(({ path, contents }) => writeFile(path, contents)));
