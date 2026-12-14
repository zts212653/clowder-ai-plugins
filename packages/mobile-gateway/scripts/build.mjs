// Bundle the gateway and its libraries (socket.io-client, qrcode) into one self-contained ESM file,
// so the package ships with no runtime dependencies.
import { build } from 'esbuild';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
await rm(new URL('dist/', root), { recursive: true, force: true });
await build({
  entryPoints: [fileURLToPath(new URL('src/index.ts', root))],
  outfile: fileURLToPath(new URL('dist/index.js', root)),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // ws (under socket.io-client) loads these optional native speedups inside try/catch.
  external: ['bufferutil', 'utf-8-validate'],
  // CommonJS libraries in an ESM bundle need a real require for Node built-ins.
  banner: { js: "import { createRequire as __mgCreateRequire } from 'node:module'; const require = __mgCreateRequire(import.meta.url);" },
  legalComments: 'eof',
  logLevel: 'warning',
});
