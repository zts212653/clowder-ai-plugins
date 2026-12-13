import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse } from 'yaml';
import { npmArgs, npmCommand } from './npm-command.mjs';

import { assertPackEntries, assertPreviewModuleClosure, sha256Sri } from '../dist/artifact-policy.js';
import { sha256Hex } from '../dist/source-policy.js';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function walk(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) throw new Error(`package symlink is forbidden: ${absolute}`);
    if (metadata.isDirectory()) files.push(...(await walk(root, absolute)));
    else if (metadata.isFile()) files.push(relative(packageRoot, absolute).replaceAll('\\', '/'));
    else throw new Error(`package contains non-regular entry: ${absolute}`);
  }
  return files;
}

const lock = JSON.parse(await readFile(join(packageRoot, 'source-lock.json'), 'utf8'));
for (const name of ['LICENSE', 'NOTICE']) {
  const actual = sha256Hex(await readFile(join(packageRoot, name)));
  if (actual !== lock.files[name]) throw new Error(`${name} does not match source lock`);
}

const rendererRoot = join(packageRoot, 'renderer');
// Import the actual distributed bridge with no browser globals. This checks its
// complete ESM dependency closure without launching upstream renderer code.
await import(pathToFileURL(join(rendererRoot, 'host-bridge.js')).href);
const noticePath = join(rendererRoot, 'THIRD-PARTY-NOTICES.txt');
const sbomPath = join(rendererRoot, 'SBOM.spdx.json');
const packReport = JSON.parse(
  execFileSync(npmCommand, [...npmArgs, 'pack', '--dry-run', '--ignore-scripts', '--json'], {
    cwd: packageRoot,
    encoding: 'utf8',
  }),
);
if (!Array.isArray(packReport) || packReport.length !== 1 || !Array.isArray(packReport[0]?.files)) {
  throw new Error('npm pack did not return one machine-readable packlist');
}
const packEntries = packReport[0].files.map(({ path }) => `package/${path}`);
assertPackEntries(packEntries);
const packEntrySet = new Set(packEntries);
if (!packEntries.some(path => /^package\/renderer\/preview\/assets\/NotoSansCJKsc-[\w-]+\.woff2$/u.test(path))) {
  throw new Error('the offline preview is missing its pinned Chinese font');
}
for (const required of [
  'package/package.json',
  'package/npm-shrinkwrap.json',
  'package/plugin.yaml',
  'package/manifest.json',
  'package/assets/icon.svg',
  'package/source-lock.json',
  'package/README.md',
  'package/README.en.md',
  'package/LICENSE',
  'package/NOTICE',
  'package/THIRD_PARTY_NOTICES.md',
  'package/dist/index.js',
  'package/renderer/index.html',
  'package/renderer/preview/index.html',
  'package/renderer/THIRD-PARTY-NOTICES.txt',
  'package/renderer/SBOM.spdx.json',
]) {
  if (!packEntrySet.has(required)) throw new Error(`npm pack omitted required entry: ${required}`);
}

// Vite splits each preview surface into a dynamic chunk. Walk the emitted ESM
// graph so a package with index.html but a missing pptx-*.js chunk is rejected
// at pack time instead of failing in the Host renderer.
const previewRoot = join(rendererRoot, 'preview');
const previewPrefix = `${relative(packageRoot, previewRoot).replaceAll('\\', '/')}/`;
const previewSources = new Map();
for (const path of await walk(previewRoot)) {
  if (!/\.(?:html|js|mjs|css)$/u.test(path)) continue;
  previewSources.set(path.slice(previewPrefix.length), await readFile(join(packageRoot, path), 'utf8'));
}
assertPreviewModuleClosure('index.html', previewSources);
for (const format of ['docx', 'pdf', 'pptx', 'xlsx']) {
  const chunk = new RegExp(`^assets/${format}-[\\w-]+\\.js$`, 'u');
  if (![...previewSources.keys()].some((path) => chunk.test(path))) {
    throw new Error(`the offline preview is missing its ${format.toUpperCase()} dynamic chunk`);
  }
}
for (const required of ['pdf.worker.js', 'pdf-resources.js', 'host-policy.css']) {
  if (!previewSources.has(required)) throw new Error(`the offline preview is missing ${required}`);
}
for (const entry of packEntries) {
  if (
    !entry.startsWith('package/dist/') &&
    !entry.startsWith('package/renderer/') &&
    ![
      'package/package.json',
      'package/npm-shrinkwrap.json',
      'package/plugin.yaml',
      'package/manifest.json',
      'package/assets/icon.svg',
      'package/source-lock.json',
      'package/README.md',
      'package/README.en.md',
      'package/LICENSE',
      'package/NOTICE',
      'package/THIRD_PARTY_NOTICES.md',
    ].includes(entry)
  ) {
    throw new Error(`npm pack contains an undeclared distribution entry: ${entry}`);
  }
}

const packageManifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
const runtimeDependencies = Object.keys(packageManifest.dependencies ?? {});
if (
  runtimeDependencies.length !== 0 ||
  packageManifest.peerDependencies !== undefined ||
  packageManifest.peerDependenciesMeta !== undefined ||
  packageManifest.optionalDependencies !== undefined ||
  packageManifest.bundledDependencies !== undefined ||
  packageManifest.bundleDependencies !== undefined ||
  packageManifest.bin !== undefined ||
  packageManifest.gypfile !== undefined ||
  ['preinstall', 'install', 'postinstall', 'prepare'].some(
    (name) => packageManifest.scripts?.[name] !== undefined,
  )
) {
  throw new Error('package.json expands the admitted runtime or install authority');
}

const notices = await readFile(noticePath, 'utf8');
if (!notices.includes(`GenOffice ${lock.tag}`) || !notices.includes('Bundled fonts')) {
  throw new Error('renderer third-party notices do not bind the frozen source and bundled fonts');
}
const sbom = JSON.parse(await readFile(sbomPath, 'utf8'));
if (sbom.spdxVersion !== 'SPDX-2.3' || !Array.isArray(sbom.files) || !Array.isArray(sbom.packages)) {
  throw new Error('renderer SBOM is not a valid SPDX 2.3 inventory');
}
const rootPackage = sbom.packages.find((entry) => entry.SPDXID === 'SPDXRef-Package-GenOffice-DOCX');
if (!/^[0-9a-f]{40}$/.test(String(rootPackage?.packageVerificationCode?.packageVerificationCodeValue))) {
  throw new Error('renderer SBOM has no package verification code');
}
const rendererPrefix = `${relative(packageRoot, rendererRoot).replaceAll('\\', '/')}/`;
const expectedFiles = (await walk(rendererRoot))
  .filter((path) => path !== `${rendererPrefix}SBOM.spdx.json`)
  .map((path) => path.slice(rendererPrefix.length))
  .sort();
const sbomFiles = new Map(
  sbom.files.map((entry) => [
    String(entry.fileName).replace(/^\.\//, ''),
    entry.checksums?.find((checksum) => checksum.algorithm === 'SHA256')?.checksumValue,
  ]),
);
if (sbomFiles.size !== expectedFiles.length) throw new Error('renderer SBOM file census is stale');
for (const path of expectedFiles) {
  const expectedDigest = sbomFiles.get(path);
  const actualDigest = sha256Hex(await readFile(join(rendererRoot, path)));
  if (expectedDigest !== actualDigest) throw new Error(`renderer SBOM digest mismatch: ${path}`);
}
if (sbom.packages.length < 2) throw new Error('renderer SBOM has no third-party dependency inventory');
if (sbom.packages.some((entry) => /electron|chromium/i.test(String(entry.name)))) {
  throw new Error('renderer SBOM contains a forbidden Electron or Chromium dependency');
}
const dependencyIds = new Set(sbom.packages.slice(1).map((entry) => entry.SPDXID));
const relatedDependencyIds = new Set(
  (Array.isArray(sbom.relationships) ? sbom.relationships : [])
    .filter(
      (entry) =>
        entry.spdxElementId === 'SPDXRef-Package-GenOffice-DOCX' && entry.relationshipType === 'DEPENDS_ON',
    )
    .map((entry) => entry.relatedSpdxElement),
);
if (dependencyIds.size !== relatedDependencyIds.size || [...dependencyIds].some((id) => !relatedDependencyIds.has(id))) {
  throw new Error('renderer SBOM dependency relationships are incomplete');
}

const manifest = parse(await readFile(join(packageRoot, 'plugin.yaml'), 'utf8'));
assert.deepEqual(
  JSON.parse(await readFile(join(packageRoot, 'manifest.json'), 'utf8')),
  manifest,
  'generated manifest.json is stale; rebuild from plugin.yaml',
);
const viewer = manifest.contributions.find((item) => item.type === 'content-preview-provider');
assert.equal(viewer?.surface.entrypoint, 'renderer/preview/index.html');
assert.equal(viewer.surface.integrity, sha256Sri(await readFile(join(packageRoot, viewer.surface.entrypoint))));
const declaredIntegrity = manifest.contributions?.[0]?.surface?.integrity;
const materializer = manifest.contributions?.[0]?.semanticMaterializer;
assert.equal(materializer?.executionClass, 'dedicated-browser-worker');
assert.equal(materializer?.entrypoint, 'renderer/semantic-worker.js');
assert.equal(materializer?.protocolVersion, '1.0.0');
assert.equal(materializer?.integrity, sha256Sri(await readFile(join(rendererRoot, 'semantic-worker.js'))));
assert.ok(packEntrySet.has('package/renderer/semantic-worker.js'));
assert.equal(typeof (await import(pathToFileURL(join(rendererRoot, 'semantic-worker.js')).href)).materializeDocx, 'function');
const actualIntegrity = sha256Sri(await readFile(join(rendererRoot, 'index.html')));
if (declaredIntegrity !== actualIntegrity) {
  throw new Error(
    `renderer integrity mismatch: manifest=${declaredIntegrity}, actual=${actualIntegrity}`,
  );
}
process.stdout.write(
  `${JSON.stringify({ ready: true, integrity: actualIntegrity, packEntries: packEntries.length })}\n`,
);
