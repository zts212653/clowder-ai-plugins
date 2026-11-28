// The renderer build separately checks these same pins against its frozen tree.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = join(import.meta.dirname, '..');

const { devDependencies } = JSON.parse(
  await readFile(join(packageRoot, 'package.json'), 'utf8'),
) as { devDependencies: Record<string, string> };

/** Version this package actually resolves for the extractor tests. */
async function resolvedVersion(name: string): Promise<string> {
  // Not `require('<name>/package.json')`: packages are free to omit that subpath
  // from `exports` (fast-xml-parser does), which makes the require fail for a
  // reason unrelated to the version. Resolve the package entry, then read the
  // manifest beside it.
  const entry = fileURLToPath(import.meta.resolve(name));
  let dir = dirname(entry);
  for (;;) {
    const candidate = join(dir, 'package.json');
    const manifest = JSON.parse(await readFile(candidate, 'utf8').catch(() => 'null')) as
      | { name?: string; version?: string }
      | null;
    if (manifest?.name === name) {
      if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
        throw new Error(`resolved ${name} has no version`);
      }
      return manifest.version;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot locate package.json for ${name}`);
    dir = parent;
  }
}

for (const name of ['jszip', 'fast-xml-parser'] as const) {
  test(`the extractor resolves the exact test pin for ${name}`, async () => {
    const version = await resolvedVersion(name);
    assert.equal(version, devDependencies[name], `${name} resolves to ${version}; use an exact devDependency pin`);
  });
}
