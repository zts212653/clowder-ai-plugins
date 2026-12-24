import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { build } from 'vite'
import subset from 'subset-font'

const root = resolve(import.meta.dirname, '..')
const all = ['quick-phrases', 'genoffice']
const read = (file) => readFile(file, 'utf8')
const fonts = join(root, 'node_modules/@fontsource-variable/noto-sans-sc')

// Keep the UI glyphs, not the complete CJK font, in each isolated document.
async function fontCSS(text) {
  const chars = [...new Set(' ' + text.replace(/[^\x21-\x7e\u3000-\u9fff\uff00-\uffef]/gu, ''))]
  let css = ''
  for (const [key, ranges] of Object.entries(JSON.parse(await read(join(fonts, 'unicode.json'))))) {
    const intervals = ranges.split(',').map((r) =>
      r
        .slice(2)
        .split('-')
        .map((n) => parseInt(n, 16)),
    )
    const used = chars.filter((c) =>
      intervals.some(([a, b = a]) => c.codePointAt(0) >= a && c.codePointAt(0) <= b),
    )
    if (!used.length) continue
    const source = 'noto-sans-sc-' + key.replace(/[[\]]/g, '') + '-wght-normal.woff2'
    const bytes = await subset(await readFile(join(fonts, 'files', source)), used.join(''), {
      targetFormat: 'woff2',
    })
    css +=
      '@font-face{font-family:"Noto Sans SC Variable";font-weight:100 900;font-display:swap;' +
      'src:url(data:font/woff2;base64,' +
      bytes.toString('base64') +
      ') format("woff2");unicode-range:' +
      used.map((c) => 'U+' + c.codePointAt(0).toString(16)).join(',') +
      '}\n'
  }
  return css
}

for (const id of process.argv.includes('--all') ? all : [basename(process.cwd())]) {
  if (!all.includes(id)) throw new Error('Run inside a plugin folder or use --all')
  const dir = join(root, 'plugins', id)
  const manifest = JSON.parse(await read(join(dir, 'clowder-plugin.json')))
  const result = await build({
    configFile: false,
    publicDir: false,
    root: dir,
    logLevel: 'error',
    envFile: false,
    build: {
      lib: { entry: join(dir, 'src/main.js'), formats: ['iife'], name: 'AirPlugin' },
      write: false,
      target: 'es2022',
      minify: 'esbuild',
      modulePreload: false,
    },
  })
  const [chunk] = result[0].output
  if (result[0].output.length !== 1 || chunk.imports.length || chunk.dynamicImports.length)
    throw new Error('Expected a single offline script')
  const js = chunk.code.replace(/<\/script/gi, '<\\/script').trim()
  const hash = createHash('sha256').update(js).digest('base64')
  const css = await Promise.all([
    ...['tokens', 'primitives', 'surface'].map((n) => read(join(import.meta.dirname, 'tier1', n + '.css'))),
    ...['style', ...(id === 'genoffice' ? ['docx', 'pptx', 'xlsx'] : [])].map((n) =>
      read(join(dir, 'src', n + '.css')),
    ),
  ])
  const csp = [
    "default-src 'none'",
    "script-src 'sha256-" + hash + "'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "connect-src 'none'",
  ].join('; ')
  const html = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="' + csp + '">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="referrer" content="no-referrer"><title>' + manifest.name + '</title>',
    '<style>',
    await fontCSS(js + manifest.name),
    ...css,
    '</style></head>',
    '<body><div id="app"></div><script>' + js + '</script></body></html>\n',
  ]
    .join('\n')
    .replace(/\r\n/g, '\n')
  const out = join(dir, 'dist')
  await mkdir(out, { recursive: true })
  await writeFile(join(out, 'index.html'), html)
  await writeFile(join(out, 'OFL.txt'), (await read(join(fonts, 'LICENSE'))).trim() + '\n')
  console.log(id, Buffer.byteLength(html), 'bytes')
}
