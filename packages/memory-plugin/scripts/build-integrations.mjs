// Build the paired, reviewed adapters separately from the sandboxed worker.
// This build cannot modify the Host's list of approved digests.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../integration/', import.meta.url));
const target = resolve(process.argv[2] || 'build/integrations');
await mkdir(target, { recursive: true });
for (const name of ['api', 'mcp-server']) {
  const dir = resolve(root, name);
  const out = await build({
    absWorkingDir: dir,
    entryPoints: ['index.ts'],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    write: false,
    logLevel: 'error',
    legalComments: 'none',
    plugins: [
      {
        name: 'paired-modules',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === 'entry-point' || args.path.startsWith('node:')) return;
            let spec = args.path;
            if (spec.startsWith('.')) {
              const path = resolve(args.resolveDir, spec).replace(/\.js$/, '.ts');
              if (existsSync(path)) return { path };
              spec = './' + relative(dir, path).split(sep).join('/').replace(/\.ts$/, '.js');
              if (spec.includes('../')) throw Error('Import escapes ' + name + ': ' + spec);
            }
            return { path: 'paired:' + spec, external: true };
          });
        },
      },
    ],
  });
  const bytes = out.outputFiles[0].contents;
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(resolve(target, name + '.mjs'), bytes);
  console.log(name, digest, bytes.length);
}
