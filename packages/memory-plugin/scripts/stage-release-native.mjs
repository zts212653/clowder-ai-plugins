import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';

// The release checks both the archive and its single selected member. Local builds
// keep using their installed binding, while release builds use only pinned assets.
export async function readVerifiedArchiveMember(url, algorithm, expected, encoding, member, cache) {
  let bytes;
  if (cache) {
    bytes = await readFile(join(cache, new URL(url).pathname.split('/').at(-1)));
  } else {
    const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
    assert.ok(response.ok, `${response.status} fetching ${url}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  assert.equal(createHash(algorithm).update(bytes).digest(encoding), expected, `Digest mismatch for ${url}`);
  const native = execFileSync('tar', ['-xzO', '-f', '-', member], { input: bytes, maxBuffer: 16 * 1024 * 1024 });
  assert.ok(native.length > 0, `Missing ${member} in ${url}`);
  return native;
}

async function stageMember(url, algorithm, expected, encoding, member, destination) {
  const contents = await readVerifiedArchiveMember(
    url, algorithm, expected, encoding, member, process.env.CLOWDER_MEMORY_NATIVE_ARCHIVES,
  );
  await writeFile(destination, contents);
}

export async function stageReleaseNative(nativeDir) {
  const lock = JSON.parse(await readFile(new URL('release-native-lock.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const workspaceLock = parse(await readFile(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8'));
  const version = manifest.dependencies['better-sqlite3'];
  assert.equal(version, lock.betterSqliteVersion, 'Refresh the pinned better-sqlite3 release archive checksums');
  for (const [target, bindings] of Object.entries(lock.bindings)) {
    for (const [abi, sha256] of Object.entries(bindings)) {
      const filename = `better-sqlite3-v${version}-node-v${abi}-${target}.tar.gz`;
      const url = `https://github.com/WiseLibs/better-sqlite3/releases/download/v${version}/${filename}`;
      await stageMember(url, 'sha256', sha256, 'hex', 'build/Release/better_sqlite3.node',
        join(nativeDir, `${target}-abi${abi}.node`));
    }
    const vecVersion = manifest.devDependencies['sqlite-vec'];
    const pkg = 'sqlite-vec-' + target.replace('win32-', 'windows-');
    const integrity = workspaceLock.packages[`${pkg}@${vecVersion}`].resolution.integrity;
    assert.match(integrity, /^sha512-/);
    const url = `https://registry.npmjs.org/${pkg}/-/${pkg}-${vecVersion}.tgz`;
    const file = target.startsWith('win32-') ? 'vec0.dll' : target.startsWith('darwin-') ? 'vec0.dylib' : 'vec0.so';
    await mkdir(join(nativeDir, target), { recursive: true });
    await stageMember(url, 'sha512', integrity.slice('sha512-'.length), 'base64', 'package/' + file,
      join(nativeDir, target, file));
  }
}
