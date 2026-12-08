import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const sdkName = '@anthropic-ai/claude-agent-sdk';
const sdkPath = process.env.CLOWDER_CLAUDE_SDK_BUILD_ENTRY ?? fileURLToPath(import.meta.resolve(sdkName));
const esbuildPath = process.env.CLOWDER_CLAUDE_SDK_ESBUILD_ENTRY;
assert.ok(isAbsolute(sdkPath), 'The SDK entry must be an absolute local path');
assert.ok(!esbuildPath || isAbsolute(esbuildPath), 'The esbuild entry must be an absolute local path');
const sdkRoot = dirname(sdkPath);
const sdkPackage = JSON.parse(await readFile(join(sdkRoot, 'package.json'), 'utf8'));
assert.equal(sdkPackage.name, sdkName);
assert.equal(sdkPackage.version, config.devDependencies[sdkName]);
const esbuild = await import(esbuildPath ? pathToFileURL(esbuildPath).href : 'esbuild');
const { build, version } = esbuild.default ?? esbuild;
assert.equal(version, config.devDependencies.esbuild);

const outputDir = join(root, 'dist');
const result = await build({
  absWorkingDir: root,
  entryPoints: {
    entrypoint: 'src/index.mjs',
    'print-helper': 'src/print-helper.mjs',
    'sdk-helper': 'src/sdk/process-helper.mjs',
  },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  alias: { [sdkName]: sdkPath },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  minify: true,
  metafile: true,
  write: false,
});
for (const output of Object.values(result.metafile.outputs)) {
  assert.ok(output.imports.every((dependency) => dependency.external && isBuiltin(dependency.path)),
    'The agent plugin entrypoint may only import Node builtins from outside the bundle');
}
assert.equal(result.outputFiles.length, 3);
await mkdir(outputDir, { recursive: true });
await copyFile(join(sdkRoot, 'LICENSE.md'), join(outputDir, 'SDK-LICENSE.md'));
await Promise.all(result.outputFiles.map(({ path, contents }) => writeFile(path, contents)));
