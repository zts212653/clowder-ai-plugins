import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const require = createRequire(import.meta.url);
const license = await readFile(join(dirname(require.resolve('marked/package.json')), 'LICENSE'), 'utf8');
const copyright = '/*!\n' + license.slice(license.indexOf('## Marked')).replace(/ \(https:\/\/[^)]+\)/g, '') + '\n*/';
const upstreamError = /Please report this to https:\/\/[^/]+\/markedjs\/marked\./;
// The CodeHub build must not surface upstream's public issue tracker. Keep the
// dependency untouched and only rewrite this diagnostic while bundling.
const localizeMarked = {
  name: 'localize-marked-client-errors',
  setup(context) {
    context.onLoad({ filter: /[\\/]marked[\\/]lib[\\/]marked\.(?:esm|umd)\.js$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      if (!upstreamError.test(source)) throw new Error('marked diagnostic changed; update the localized message');
      return { contents: source.replace(upstreamError, '请检查 Markdown 内容后重试。'), loader: 'js' };
    });
  },
};
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('.build/ui/main.js', root))],
  bundle: true, write: false, format: 'iife', target: 'es2022', minify: true,
  legalComments: 'none', banner: { js: copyright }, plugins: [localizeMarked],
});
if (!outputFiles?.[0]) throw new Error('esbuild produced no panel bundle');
const css = await readFile(new URL('.build/ui/style.css', root), 'utf8');
const js = outputFiles[0].text.replaceAll('</script', '<\\/script');
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CodeHub 问题反馈</title><style>${css}</style><body><main id="app"></main><script>${js}</script></body></html>`;
if (/github|please report this to/i.test(html)) throw new Error('panel.html contains a forbidden upstream handoff string');
await writeFile(new URL('dist/panel.html', root), html);
