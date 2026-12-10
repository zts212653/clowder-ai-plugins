import { readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = resolve(root, 'dist');
const modules = await readdir(dist, { recursive: true, withFileTypes: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: modules
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => resolve(entry.parentPath, entry.name).replaceAll('\\', '/'))
    .sort(),
  outdir: dist,
  outbase: dist,
  bundle: true,
  plugins: [{
    name: 'inline-contract-requires',
    setup({ onLoad }) {
      // The ESM contract uses createRequire for its JSON schemas and Ajv.
      // Unbind that local require so esbuild records and bundles literal imports.
      onLoad({ filter: /plugin-contract[\\/]dist[\\/].*\.js$/ }, async ({ path }) => {
        const code = await readFile(path, 'utf8');
        const contents = code.replace(/^const require = createRequire\(import\.meta\.url\);\r?\n/mu, '');
        if (code !== contents) return { contents, resolveDir: dirname(path) };
      });
    },
  }],
  splitting: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // Fastify's CommonJS dependencies still load built-ins through require.
  banner: { js: "import { createRequire as requireFromBundle } from 'node:module';\nconst require = requireFromBundle(import.meta.url);" },
  keepNames: true,
  allowOverwrite: true,
  metafile: true,
});
for (const [path, output] of Object.entries(result.metafile.outputs)) {
  for (const dependency of output.imports) {
    if (dependency.external && !isBuiltin(dependency.path)) {
      throw new Error(`${path} retains an external runtime dependency: ${dependency.path}`);
    }
  }
}
