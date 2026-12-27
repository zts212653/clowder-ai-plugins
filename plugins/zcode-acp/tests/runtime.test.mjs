import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { BridgeConfigError, prepareDataDir, providerConfigPath, sweepStaleProviderConfigs } from '../src/zcode-runtime.mjs';

describe('data directory guard', () => {
  let root;
  let home;
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'zcode-acp-dirs-'));
    home = join(root, 'home');
    mkdirSync(join(home, '.zcode', 'cli'), { recursive: true });
    symlinkSync(home, join(root, 'home-alias'));
    symlinkSync(join(home, '.zcode'), join(root, 'zcode-alias'));
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  const refused = (dir) => assert.throws(() => prepareDataDir(dir, { home }), BridgeConfigError, dir);
  const refusedFor = (dir, homeDir) => assert.throws(() => prepareDataDir(dir, { home: homeDir }), BridgeConfigError, dir);

  test('home, the desktop ~/.zcode and paths inside it are refused', () => {
    refused(home);
    refused(join(home, '.zcode'));
    refused(join(home, '.zcode', 'sub'));
  });

  test('aliases resolving to them are refused too', () => {
    refused(join(root, 'home-alias'));
    refused(join(root, 'zcode-alias'));
    refused(join(root, 'zcode-alias', 'sub'));
  });

  test('a data dir whose .zcode points into the desktop data is refused', () => {
    const sneaky = join(root, 'sneaky');
    mkdirSync(sneaky);
    symlinkSync(join(home, '.zcode'), join(sneaky, '.zcode'));
    refused(sneaky);
  });

  test('nothing is created for a refused directory', () => {
    refused(join(root, 'zcode-alias', 'fresh'));
    assert.equal(existsSync(join(home, '.zcode', 'fresh')), false);
  });

  test('a differently cased spelling of the desktop home is refused without writing', (t) => {
    const desktop = join(root, 'DesktopHome');
    mkdirSync(join(desktop, '.zcode'), { recursive: true });
    const variant = join(root, 'desktophome');
    if (!existsSync(variant)) return t.skip('case-sensitive file system');
    assert.throws(() => prepareDataDir(variant, { home: desktop }), BridgeConfigError);
    assert.throws(() => prepareDataDir(join(variant, '.ZCODE', 'sub'), { home: desktop }), BridgeConfigError);
    assert.equal(existsSync(join(desktop, 'zcode-acp')), false, 'nothing created in the desktop home');
  });

  test('without a desktop ~/.zcode yet, the home (any spelling) is still refused', () => {
    const fresh = join(root, 'FreshHome');
    mkdirSync(fresh);
    refusedFor(fresh, fresh);
    refusedFor(join(fresh, '.zcode', 'sub'), fresh);
    if (existsSync(join(root, 'freshhome'))) refusedFor(join(root, 'freshhome'), fresh);
    assert.equal(existsSync(join(fresh, '.zcode')), false);
    assert.equal(existsSync(join(fresh, 'zcode-acp')), false);
  });

  test('storage directories linked into the desktop data are refused, with zero writes', () => {
    mkdirSync(join(home, '.zcode', 'cli', 'db'), { recursive: true });
    writeFileSync(join(home, '.zcode', 'cli', 'db', 'db.sqlite'), 'desktop');
    const desktopTree = () => execFileSync('find', [join(home, '.zcode')]).toString();
    const before = desktopTree();
    const layout = (name, build) => {
      const dir = join(root, name);
      mkdirSync(join(dir, '.zcode'), { recursive: true });
      build(dir);
      return dir;
    };
    const cases = [
      layout('link-cli', (dir) => symlinkSync(join(home, '.zcode', 'cli'), join(dir, '.zcode', 'cli'))),
      layout('link-dangling', (dir) => symlinkSync(join(home, '.zcode', 'v2'), join(dir, '.zcode', 'v2'))),
    ];
    for (const dir of cases) {
      refused(dir);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false, `${dir}: nothing created`);
    }
    assert.equal(desktopTree(), before, 'desktop data untouched');
  });

  test('relative links inside a migrated directory are judged where the OS resolves them', () => {
    mkdirSync(join(home, '.zcode', 'cli', 'db'), { recursive: true });
    const desktopTree = () => execFileSync('find', [join(home, '.zcode')]).toString();
    const before = desktopTree();
    const migrated = (name, linkName, linkText) => {
      const moved = join(root, `${name}-moved`, 'zcode'); // real directory the data was moved to
      mkdirSync(moved, { recursive: true });
      symlinkSync(linkText, join(moved, linkName)); // relative to the moved location, not the data dir
      const dir = join(root, name);
      mkdirSync(dir);
      symlinkSync(moved, join(dir, '.zcode'));
      return dir;
    };
    for (const dir of [
      migrated('migrated-existing', 'cli', '../../home/.zcode/cli'),
      migrated('migrated-dangling', 'v2', '../../home/.zcode/v2-new'),
    ]) {
      refused(dir);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false, `${dir}: refused before the bridge dir is created`);
    }
    assert.equal(desktopTree(), before, 'desktop data untouched');
  });

  test('a link loop below .zcode is reported instead of guessed', () => {
    const dir = join(root, 'link-loop');
    mkdirSync(join(dir, '.zcode'), { recursive: true });
    symlinkSync('b', join(dir, '.zcode', 'cli'));
    symlinkSync('cli', join(dir, '.zcode', 'b'));
    assert.throws(() => prepareDataDir(dir, { home }), (error) => error instanceof BridgeConfigError && /too many symbolic links/i.test(error.message));
    assert.equal(existsSync(join(dir, 'zcode-acp')), false);
  });

  test("the bridge's own zcode-acp directory may not lead into the desktop data either", () => {
    mkdirSync(join(home, '.zcode', 'cli'), { recursive: true });
    const dir = join(root, 'own-dir-link');
    mkdirSync(dir);
    symlinkSync(join(home, '.zcode', 'cli'), join(dir, 'zcode-acp'));
    refused(dir);
    assert.equal(existsSync(join(home, '.zcode', 'cli', 'run')), false, 'no provider config written through the link');
  });

  describe('when the desktop itself has migrated its data', () => {
    // Each case gets its own desktop home whose .zcode/cli was moved out and linked back.
    const migratedDesktop = (name) => {
      const desktopHome = join(root, `${name}-desktop-home`);
      const moved = join(root, `${name}-desktop-cli`);
      mkdirSync(join(moved, 'db'), { recursive: true });
      writeFileSync(join(moved, 'db', 'db.sqlite'), 'desktop db');
      mkdirSync(join(desktopHome, '.zcode'), { recursive: true });
      symlinkSync(moved, join(desktopHome, '.zcode', 'cli'));
      return { desktopHome, moved };
    };
    const tree = (path) => execFileSync('find', [path]).toString();

    test('a bridge link into the moved desktop storage is refused, with zero writes', () => {
      const { desktopHome, moved } = migratedDesktop('shared-dir');
      const before = tree(moved);
      const dir = join(root, 'shared-dir-data');
      mkdirSync(join(dir, '.zcode'), { recursive: true });
      symlinkSync(moved, join(dir, '.zcode', 'cli'));
      refusedFor(dir, desktopHome);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false);
      assert.equal(tree(moved), before);
    });

    test('a desktop link into the bridge storage is refused too (migration on the bridge side)', () => {
      const desktopHome = join(root, 'bridge-side-desktop-home');
      const dir = join(root, 'bridge-side-data');
      mkdirSync(join(dir, '.zcode', 'cli'), { recursive: true });
      mkdirSync(join(desktopHome, '.zcode'), { recursive: true });
      symlinkSync(join(dir, '.zcode', 'cli'), join(desktopHome, '.zcode', 'cli'));
      refusedFor(dir, desktopHome);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false);
    });

    test('an independent data dir is still accepted', () => {
      const { desktopHome } = migratedDesktop('independent');
      const dir = join(root, 'independent-data');
      mkdirSync(join(dir, '.zcode', 'cli', 'db'), { recursive: true });
      writeFileSync(join(dir, '.zcode', 'cli', 'db', 'db.sqlite'), 'bridge db');
      assert.equal(prepareDataDir(dir, { home: desktopHome }), dir);
    });
  });

  test('links that stay outside the desktop data are fine', () => {
    const dir = join(root, 'link-benign');
    mkdirSync(join(dir, '.zcode'), { recursive: true });
    mkdirSync(join(root, 'benign-cli'));
    symlinkSync(join(root, 'benign-cli'), join(dir, '.zcode', 'cli'));
    symlinkSync(join(dir, '.zcode'), join(dir, '.zcode', 'loop')); // cycles are tolerated
    assert.equal(prepareDataDir(dir, { home }), dir);
  });

  test('a separate directory is accepted and created owner-only', () => {
    const dir = prepareDataDir(join(home, '.zcode-acp'), { home });
    assert.equal(statSync(join(dir, 'zcode-acp')).mode & 0o777, 0o700);
  });
});

describe('per-instance provider config', () => {
  let dataDir;
  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'zcode-acp-run-'));
  });
  after(() => rmSync(dataDir, { recursive: true, force: true }));

  test('each bridge process gets its own provider config path', () => {
    assert.notEqual(providerConfigPath(dataDir, 101), providerConfigPath(dataDir, 202));
    assert.match(providerConfigPath(dataDir, 101), /provider-101\.json$/);
  });

  test('the 0.1.0 shared config is left alone: nothing tells whether an old bridge still uses it', () => {
    const legacy = join(dataDir, 'zcode-acp', 'provider_config.json');
    mkdirSync(join(dataDir, 'zcode-acp'), { recursive: true });
    writeFileSync(legacy, '{}');
    sweepStaleProviderConfigs(dataDir);
    assert.equal(existsSync(legacy), true);
  });

  test('configs left by dead processes are swept, live ones are kept', () => {
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
    for (const pid of [dead, process.pid]) {
      const path = providerConfigPath(dataDir, pid);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '{}');
    }
    const removed = sweepStaleProviderConfigs(dataDir);
    assert.deepEqual(removed, [providerConfigPath(dataDir, dead)]);
    assert.deepEqual(readdirSync(join(providerConfigPath(dataDir, process.pid), '..')), [`provider-${process.pid}.json`]);
  });
});
