import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('builds the distributed client from the plugin source and locked build dependencies', async () => {
  const packageRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'collective-client-build-'));
  const fixturePackage = join(fixtureRoot, 'collective-connector');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    await cp(join(packageRoot, 'client'), join(fixturePackage, 'client'), {
      recursive: true,
      filter: (source) => basename(source) !== '__tests__',
    });
    const contracts = join(fixturePackage, 'src/business/contracts');
    await mkdir(dirname(contracts), { recursive: true });
    await cp(join(packageRoot, 'src/business/contracts'), contracts, { recursive: true });
    await symlink(join(packageRoot, 'node_modules'), join(fixturePackage, 'node_modules'), linkType);

    const options = { cwd: fixturePackage, stdio: 'inherit', timeout: 60_000 } as const;
    execFileSync(process.execPath, ['client/scripts/build.mjs'], options);

    const dist = join(fixturePackage, 'assets/client');
    expect(await readFile(join(dist, 'index.html'), 'utf8')).toContain('/collective-client/app.js');
    const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
    expect(manifest.files.map((file: { path: string }) => file.path).sort()).toEqual([
      '/collective-client/app.css',
      '/collective-client/app.js',
      '/collective-client/collective-landing-A.png',
      '/collective-client/html-preview.html',
      '/index.html',
    ]);
    for (const file of manifest.files) {
      const bytes = await readFile(join(dist, file.path));
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes.length).toBe(file.size);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
    }
    expect(await readFile(join(dist, 'collective-client/collective-landing-A.png'))).toEqual(
      await readFile(join(fixturePackage, 'client/assets/collective-landing-A.png')),
    );
    expect(await readFile(join(dist, 'collective-client/app.css'), 'utf8')).toContain(
      '/collective-client/collective-landing-A.png',
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}, 120_000);
