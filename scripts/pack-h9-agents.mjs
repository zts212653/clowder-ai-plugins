import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = resolve(process.argv[2] ?? 'agent-archives');
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run npm run pack:h9-agents from the plugin repository.');
const packages = ['agy', 'claude-code', 'codeagent', 'codex', 'dsh', 'kimi', 'opencode', 'a2a'];

function canonicalContentDigest(packageRoot) {
  const hash = createHash('sha512');
  function walk(directory, prefix) {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const memberPath = join(directory, entry.name);
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(memberPath, relative);
      } else {
        assert.ok(entry.isFile(), 'Unexpected archive member type: ' + relative);
        const bytes = readFileSync(memberPath);
        hash.update(JSON.stringify([relative, bytes.length]) + '\n');
        hash.update(bytes);
      }
    }
  }
  walk(packageRoot, '');
  return 'sha512-' + hash.digest('base64');
}

mkdirSync(destination, { recursive: true });
const destinationRoot = realpathSync(destination);
const stagingRoot = realpathSync(tmpdir());
const staging = mkdtempSync(join(stagingRoot, 'clowder-agent-pack-'));
try {
  const verified = packages.map((name) => {
    const cwd = join(root, 'packages', 'agent-' + name);
    const source = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    execFileSync(process.execPath, [npm, 'run', 'build'], { cwd, stdio: 'inherit' });
    const output = execFileSync(
      process.execPath,
      [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', staging],
      { cwd, encoding: 'utf8' },
    );
    const [{ filename, files }] = JSON.parse(output);
    assert.equal(basename(filename), filename);
    const members = new Set(files.map(({ path }) => path));
    for (const required of ['package.json', 'plugin.yaml', 'agent-adapter-v2.json']) {
      assert.ok(members.has(required), `${filename} is missing ${required}`);
    }
    assert.ok(!members.has('agent-adapter.json') && ![...members].some((member) => member.startsWith('candidates/')));
    if (name === 'claude-code') assert.ok(members.has('dist/SDK-LICENSE.md'));
    if (name === 'dsh') assert.ok(members.has('src/dsh-l0-series.mjs'), filename + ' is missing its Desktop startup module');
    const archive = join(staging, filename);
    const unpacked = mkdtempSync(join(staging, 'unpacked-'));
    // GNU tar treats a colon in an archive path as a remote host separator.
    execFileSync('tar', ['-xf', '../' + filename], { cwd: unpacked });
    const packageRoot = join(unpacked, 'package');
    const manifest = parse(readFileSync(join(packageRoot, 'plugin.yaml'), 'utf8'));
    const adapterDeclaration = JSON.parse(readFileSync(join(packageRoot, 'agent-adapter-v2.json'), 'utf8'));
    const packed = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
    assert.equal(packed.name, `@clowder-ai/agent-${name}`);
    assert.equal(manifest.pluginId, `official.agent-${name}`);
    assert.equal(packed.version, source.version);
    assert.equal(manifest.version, packed.version);
    assert.equal(manifest.runtime.transport, 'builtin');
    assert.ok(members.has(manifest.runtime.entrypoint), `${filename} is missing its runtime entrypoint`);
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.deepEqual(packed[field] ?? {}, {}, `${filename} must be self-contained`);
    }
    execFileSync(process.execPath, [
      '--no-global-search-paths',
      '--input-type=module',
      '--eval',
      'import assert from "node:assert/strict"; const { default: entry } = await import(process.argv[1]); assert.equal(typeof entry.create, "function");',
      pathToFileURL(join(packageRoot, manifest.runtime.entrypoint)).href,
    ], { cwd: packageRoot, stdio: 'inherit' });
    assert.equal(adapterDeclaration.protocolVersion, 2);
    assert.ok(adapterDeclaration.adapters.length > 0);
    const bytes = readFileSync(archive);
    return {
      packageName: packed.name,
      pluginId: manifest.pluginId,
      version: packed.version,
      filename,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sri: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      contentSri: canonicalContentDigest(packageRoot),
      size: bytes.length,
      manifest,
      adapterDeclaration,
    };
  });
  for (const { filename, sri, contentSri } of verified) {
    copyFileSync(join(staging, filename), join(destinationRoot, filename));
    console.log(filename, sri, contentSri);
  }
  writeFileSync(join(destinationRoot, 'agent-archives.json'), JSON.stringify({ packages: verified }, null, 2) + '\n');
} finally {
  assert.equal(dirname(realpathSync(staging)), stagingRoot);
  rmSync(staging, { recursive: true, force: true });
}
