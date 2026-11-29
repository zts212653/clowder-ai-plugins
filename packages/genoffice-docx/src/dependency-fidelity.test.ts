import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

const packageRoot = join(import.meta.dirname, '..');
const { devDependencies } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  devDependencies: Record<'jszip' | 'fast-xml-parser', string>;
};
const previewXmlDependencies = JSON.parse(
  readFileSync(join(import.meta.dirname, 'preview-xml-test-pins.json'), 'utf8'),
) as Record<string, string>;

// Read package metadata from Node's lookup paths even when exports hides package.json.
function checkVersion(name: string, expected: string, from: string) {
  const path = createRequire(from).resolve.paths(name)
    ?.map((directory) => join(directory, name, 'package.json'))
    .find(existsSync);
  assert.ok(path, `cannot resolve ${name} from ${from}`);
  const metadata = JSON.parse(readFileSync(path, 'utf8')) as { version: string };
  assert.equal(metadata.version, expected, `${name} must match the frozen preview version`);
  return realpathSync(path);
}

test('the extractor resolves the exact JSZip pin', () => {
  checkVersion('jszip', devDependencies.jszip, import.meta.url);
});

test('the extractor resolves the frozen XML parser and dependency versions', () => {
  const parser = checkVersion('fast-xml-parser', devDependencies['fast-xml-parser'], import.meta.url);
  for (const [name, version] of Object.entries(previewXmlDependencies)) {
    checkVersion(name, version, parser);
  }
});
