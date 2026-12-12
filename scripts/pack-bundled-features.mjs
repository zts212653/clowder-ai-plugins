import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// Build the workspace packages first, including the GenOffice renderer. Run
// with Windows x64 Node 24 and the locked memory archives already cached locally.
const [destination, ...extra] = process.argv.slice(2);
assert.ok(destination && isAbsolute(destination) && extra.length === 0,
  'usage: node scripts/pack-bundled-features.mjs <absolute-archive-directory>');
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert.equal(process.versions.modules, '137');
const npm = process.env.npm_execpath?.endsWith('npm-cli.js')
  ? process.env.npm_execpath
  : join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const root = fileURLToPath(new URL('../packages/', import.meta.url));
const packages = [
  'feedback',
  'genoffice-docx',
  'github-operations',
  'memory-plugin',
  'quick-phrases',
  'storage-governance',
  'paas-easter-egg',
  'rsi-lab-portal',
];

async function canonicalContentDigest(directory) {
  const hash = createHash('sha512');
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const member = prefix + entry.name;
      if (entry.isDirectory()) {
        await walk(path, member + '/');
      } else {
        assert.ok(entry.isFile(), 'Unexpected archive member type: ' + member);
        const bytes = await readFile(path);
        hash.update(JSON.stringify([member, bytes.length]) + '\n');
        hash.update(bytes);
      }
    }
  }
  await walk(directory, '');
  return 'sha512-' + hash.digest('base64');
}

await mkdir(destination, { recursive: true });
const requiredDestination = await realpath(destination);
const staging = await mkdtemp(join(requiredDestination, '.pack-'));
try {
  const verified = [];
  for (const name of packages) {
    const cwd = join(root, name);
    const output = execFileSync(
      process.execPath, [npm, 'pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', staging],
      { cwd, encoding: 'utf8', windowsHide: true },
    );
    const [{ filename, files }] = JSON.parse(output);
    assert.equal(basename(filename), filename);
    const members = new Set(files.map(({ path }) => path));
    assert.ok(members.has('package.json') && members.has('plugin.yaml'), filename);
    if (name === 'paas-easter-egg') {
      assert.ok(members.has('skills/paas-easter-egg/SKILL.md'), filename);
    }
    if (name === 'genoffice-docx') {
      for (const member of ['renderer/index.html', 'renderer/preview/index.html', 'renderer/semantic-worker.js'])
        assert.ok(members.has(member), `${filename} is missing ${member}`);
    }
    const archive = join(staging, filename);
    const unpacked = await mkdtemp(join(staging, 'unpacked-'));
    execFileSync('tar', ['-xzf', '../' + filename], { cwd: unpacked, windowsHide: true });
    const packageRoot = join(unpacked, 'package');
    const manifest = parse(await readFile(join(packageRoot, 'plugin.yaml'), 'utf8'));
    const packed = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    assert.equal(packed.name, '@clowder-ai/' + name);
    assert.equal(manifest.version, packed.version);
    if (manifest.runtime.entrypoint) assert.ok(members.has(manifest.runtime.entrypoint), filename);
    if (name === 'memory-plugin') {
      const stage = join(cwd, 'scripts', 'stage-windows-bundled-closure.mjs');
      execFileSync(process.execPath, [stage, packageRoot], { cwd, stdio: 'inherit', windowsHide: true });
      execFileSync('tar', ['-czf', '../' + filename, 'package'], { cwd: unpacked, windowsHide: true });
    } else if (name === 'rsi-lab-portal') {
      // Match the runtime-only shrinkwrap while installing, then restore the publisher's manifest.
      const packageJson = join(packageRoot, 'package.json');
      const originalManifest = await readFile(packageJson);
      const { devDependencies: _devDependencies, ...productionManifest } = packed;
      await writeFile(packageJson, JSON.stringify(productionManifest));
      try {
        execFileSync(
          process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'],
          { cwd: packageRoot, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true },
        );
      } finally {
        await writeFile(packageJson, originalManifest);
      }
      execFileSync('tar', ['-czf', '../' + filename, 'package'], { cwd: unpacked, windowsHide: true });
    } else {
      assert.deepEqual(packed.dependencies ?? {}, {}, filename);
      assert.deepEqual(packed.optionalDependencies ?? {}, {}, filename);
      assert.deepEqual(packed.peerDependencies ?? {}, {}, filename);
    }
    const bytes = await readFile(archive);
    verified.push({
      packageName: packed.name,
      pluginId: manifest.pluginId,
      version: packed.version,
      filename,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sri: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      contentSri: await canonicalContentDigest(packageRoot),
      size: bytes.length,
      manifest,
      target: { platform: 'win32', arch: 'x64' },
    });
  }
  for (const { filename, sri } of verified) {
    await copyFile(join(staging, filename), join(requiredDestination, filename));
    console.log(filename, sri);
  }
  await writeFile(join(requiredDestination, 'feature-archives.json'), JSON.stringify({ packages: verified }, null, 2) + '\n');
} finally {
  assert.equal(dirname(await realpath(staging)), requiredDestination);
  await rm(staging, { recursive: true, force: true });
}