import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const additions = process.argv.includes('--native-helper') ? { 'native-helper': 'src/native-helper.mjs' } : {};
for (const flag of process.argv.slice(2).filter((arg) => arg.startsWith('--entry='))) {
  const [name, source] = flag.slice('--entry='.length).split(':', 2);
  additions[name] = source;
}
// Use YAML's ESM parser for the Desktop configuration. Its CommonJS entry
// relies on dynamic require after becoming part of the self-contained bundle.
const alias = process.argv.includes('--yaml-esm')
  ? { yaml: fileURLToPath(new URL('browser/index.js', import.meta.resolve('yaml/package.json'))) }
  : undefined;
const result = await build({
  entryPoints: { entrypoint: 'src/index.mjs', ...additions },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  alias,
  metafile: true,
  write: false,
});
for (const output of Object.values(result.metafile.outputs)) {
  assert.ok(output.imports.every(({ external, path }) => external && isBuiltin(path)),
    'The agent plugin entrypoint may only import Node builtins from outside the bundle');
}
await mkdir('dist', { recursive: true });
await Promise.all(result.outputFiles.map(({ path, contents }) => writeFile(path, contents)));
