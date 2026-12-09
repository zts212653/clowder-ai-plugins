import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');
const data = async (name, mime) => 'data:' + mime + ';base64,' +
  (await readFile(new URL('assets/' + name, root))).toString('base64');
const [template, style, credential, bridge, panel, logo, ragdoll, maine, siamese] = await Promise.all([
  read('ui/panel.html'), read('ui/style.css'), read('ui/credential.css'), read('ui/bridge.js'), read('ui/panel.js'),
  data('logo.svg', 'image/svg+xml'), data('cat-ragdoll-wave.png', 'image/png'),
  data('cat-maine-wave.png', 'image/png'), data('cat-siamese-wave.png', 'image/png'),
]);
const script = source => source.replace(/<\/script/gi, '<\\/script');
const replacements = {
  STYLES: credential + '\n' + style, BRIDGE: script(bridge), PANEL: script(panel),
  LOGO: logo, RAGDOLL: ragdoll, MAINE: maine, SIAMESE: siamese,
};
const html = template.replace(/__(STYLES|BRIDGE|PANEL|LOGO|RAGDOLL|MAINE|SIAMESE)__/g, (_, key) => replacements[key]);
await Promise.all([
  writeFile(new URL('dist/panel.html', root), html),
  writeFile(new URL('dist/credential.css', root), credential),
]);
