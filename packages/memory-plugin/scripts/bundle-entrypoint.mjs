import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// The memory wire contract lives on its own version line and is not published to
// a registry: the Host vendors the identical tgz. A catalog package may not ship
// its own node_modules, and the Host materializes only exact registry versions,
// so an external contract import would never resolve inside the installed worker.
// Inline that one module into every emitted entry; the SDK stays external because
// the Host materializes it from this package's own shrinkwrap.
const memoryDir = fileURLToPath(new URL('../', import.meta.url));

async function emittedModules(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return emittedModules(path);
      return entry.isFile() && entry.name.endsWith('.js') ? [path] : [];
    }),
  );
  return nested.flat();
}

async function bundle(directory) {
  const dist = join(directory, 'dist');
  await build({
    absWorkingDir: directory,
    // Filesystem enumeration order changes esbuild's shared imports and chunk hashes.
    entryPoints: (await emittedModules(dist)).map(path => path.replaceAll('\\', '/')).sort(),
    outdir: dist,
    outbase: dist,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    external: ['@clowder-ai/plugin-sdk', 'better-sqlite3'],
    // ESM bundles can still contain CommonJS packages that load Node built-ins.
    banner: {
      js: "import { createRequire as requireFromBundle } from 'node:module';\nconst require = requireFromBundle(import.meta.url);",
    },
    allowOverwrite: true,
    logLevel: 'warning',
  });
}

const registryNative = process.argv.includes('--registry-native');
if (registryNative) {
  const { bundleRelease } = await import('./build-release-bundle.mjs');
  await bundleRelease(memoryDir, bundle);
} else {
  await bundle(memoryDir);
}

// The Host installs dependencies with lifecycle scripts disabled. Stage the
// tested native binary inside our archive so activation never builds or fetches it.
const nativeDir = join(memoryDir, 'dist', 'native');
await mkdir(nativeDir, { recursive: true });
if (registryNative) {
  const { stageReleaseNative } = await import('./stage-release-native.mjs');
  await stageReleaseNative(nativeDir);
} else {
  const require = createRequire(import.meta.url);
  const sqlitePackage = dirname(require.resolve('better-sqlite3/package.json'));
  const localName = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const verifiedBindings = process.env.CLOWDER_MEMORY_NATIVE_DIR;
  if (verifiedBindings) {
    const names = (await readdir(verifiedBindings)).filter((name) => /^[a-z0-9]+-[a-z0-9]+-abi[0-9]+\.node$/u.test(name));
    if (!names.includes(localName)) throw new Error(`Missing locally testable SQLite binary ${localName}`);
    await Promise.all(names.map((name) => copyFile(join(verifiedBindings, name), join(nativeDir, name))));
  } else {
    try {
      await copyFile(join(sqlitePackage, 'build', 'Release', 'better_sqlite3.node'), join(nativeDir, localName));
    } catch (error) {
      if (error.code !== 'ENOENT' || process.platform !== 'win32' || process.arch !== 'x64') throw error;
      // A frozen install with lifecycle scripts disabled has no local SQLite binding.
      const { stageReleaseNative } = await import('./stage-release-native.mjs');
      await stageReleaseNative(nativeDir, { platform: 'win32-x64', abi: process.versions.modules });
    }
  }

  // Stage the vec0 extension for the current build platform. It is a build-time
  // dependency only, so installed workers do not resolve it from node_modules.
  const platform = `${process.platform}-${process.arch}`;
  if (['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'].includes(platform)) {
    const extension = require('sqlite-vec').getLoadablePath();
    await mkdir(join(nativeDir, platform), { recursive: true });
    await copyFile(extension, join(nativeDir, platform, basename(extension)));
  }
}
