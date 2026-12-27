import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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

  test('links anywhere below <data dir>/.zcode that lead into the desktop data are refused, with zero writes', () => {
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
      layout('link-db', (dir) => {
        mkdirSync(join(dir, '.zcode', 'cli'));
        symlinkSync(join(home, '.zcode', 'cli', 'db'), join(dir, '.zcode', 'cli', 'db'));
      }),
      layout('link-file', (dir) => {
        mkdirSync(join(dir, '.zcode', 'cli', 'db'), { recursive: true });
        symlinkSync(join(home, '.zcode', 'cli', 'db', 'db.sqlite'), join(dir, '.zcode', 'cli', 'db', 'db.sqlite'));
      }),
      layout('link-dangling', (dir) => symlinkSync(join(home, '.zcode', 'v2'), join(dir, '.zcode', 'v2'))),
      layout('link-via-elsewhere', (dir) => {
        const elsewhere = join(root, 'elsewhere-cli');
        mkdirSync(elsewhere);
        symlinkSync(join(home, '.zcode', 'cli', 'db'), join(elsewhere, 'db'));
        symlinkSync(elsewhere, join(dir, '.zcode', 'cli'));
      }),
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
      const moved = join(root, `${name}-moved`, 'cli'); // real directory the data was moved to
      mkdirSync(moved, { recursive: true });
      symlinkSync(linkText, join(moved, linkName)); // relative to the moved location, not the data dir
      const dir = join(root, name);
      mkdirSync(join(dir, '.zcode'), { recursive: true });
      symlinkSync(moved, join(dir, '.zcode', 'cli'));
      return dir;
    };
    for (const dir of [
      migrated('migrated-existing', 'db', '../../home/.zcode/cli/db'),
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
    symlinkSync('b', join(dir, '.zcode', 'a'));
    symlinkSync('a', join(dir, '.zcode', 'b'));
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

  test('a hard link to a desktop file is refused; hard links within the data dir are fine', () => {
    mkdirSync(join(home, '.zcode', 'cli', 'db'), { recursive: true });
    const desktopDb = join(home, '.zcode', 'cli', 'db', 'db.sqlite');
    if (!existsSync(desktopDb)) writeFileSync(desktopDb, 'desktop');
    const dir = join(root, 'hard-link');
    mkdirSync(join(dir, '.zcode', 'cli', 'db'), { recursive: true });
    linkSync(desktopDb, join(dir, '.zcode', 'cli', 'db', 'db.sqlite'));
    refused(dir);
    assert.equal(existsSync(join(dir, 'zcode-acp')), false);
    const own = join(root, 'hard-link-own');
    mkdirSync(join(own, '.zcode'), { recursive: true });
    writeFileSync(join(own, '.zcode', 'a'), 'x');
    linkSync(join(own, '.zcode', 'a'), join(own, '.zcode', 'b'));
    assert.equal(prepareDataDir(own, { home }), own);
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

    test('a bridge file hard-linked to the moved desktop database is refused', () => {
      const { desktopHome, moved } = migratedDesktop('shared-file');
      const dir = join(root, 'shared-file-data');
      mkdirSync(join(dir, '.zcode', 'cli', 'db'), { recursive: true });
      linkSync(join(moved, 'db', 'db.sqlite'), join(dir, '.zcode', 'cli', 'db', 'db.sqlite'));
      refusedFor(dir, desktopHome);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false);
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
      linkSync(join(dir, '.zcode', 'cli', 'db', 'db.sqlite'), join(dir, '.zcode', 'cli', 'db', 'backup.sqlite'));
      assert.equal(prepareDataDir(dir, { home: desktopHome }), dir);
    });
  });

  describe('files shared through symbolic links', () => {
    const fixture = (name) => {
      const desktopHome = join(root, `${name}-desktop-home`);
      mkdirSync(join(desktopHome, '.zcode', 'cli', 'db'), { recursive: true });
      const dir = join(root, `${name}-data`);
      mkdirSync(join(dir, '.zcode', 'cli', 'db'), { recursive: true });
      return { desktopHome, dir, desktopDb: join(desktopHome, '.zcode', 'cli', 'db', 'db.sqlite'), bridgeDb: join(dir, '.zcode', 'cli', 'db', 'db.sqlite') };
    };

    test('both sides linking to the same outside file is refused', () => {
      const { desktopHome, dir, desktopDb, bridgeDb } = fixture('both-link');
      const outside = join(root, 'both-link-outside.sqlite');
      writeFileSync(outside, 'db');
      symlinkSync(outside, desktopDb);
      symlinkSync(outside, bridgeDb);
      refusedFor(dir, desktopHome);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false);
    });

    test('a desktop link to a plain bridge file is refused', () => {
      const { desktopHome, dir, desktopDb, bridgeDb } = fixture('desktop-link');
      writeFileSync(bridgeDb, 'db');
      symlinkSync(bridgeDb, desktopDb);
      refusedFor(dir, desktopHome);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false);
    });

    test('links to separate files on each side are fine', () => {
      const { desktopHome, dir, desktopDb, bridgeDb } = fixture('separate-links');
      writeFileSync(join(root, 'separate-a.sqlite'), 'a');
      writeFileSync(join(root, 'separate-b.sqlite'), 'b');
      symlinkSync(join(root, 'separate-a.sqlite'), desktopDb);
      symlinkSync(join(root, 'separate-b.sqlite'), bridgeDb);
      assert.equal(prepareDataDir(dir, { home: desktopHome }), dir);
    });
  });

  describe('links to files that do not exist yet', () => {
    const fixture = (name) => {
      const desktopHome = join(root, `${name}-desktop-home`);
      mkdirSync(join(desktopHome, '.zcode', 'cli', 'db'), { recursive: true });
      const dir = join(root, `${name}-data`);
      mkdirSync(join(dir, '.zcode', 'cli', 'db'), { recursive: true });
      const outside = join(root, `${name}-outside`);
      mkdirSync(outside);
      return { desktopHome, dir, outside, desktopDb: join(desktopHome, '.zcode', 'cli', 'db', 'db.sqlite'), bridgeDb: join(dir, '.zcode', 'cli', 'db', 'db.sqlite') };
    };

    test('both sides pointing at the same future file is refused', () => {
      const { desktopHome, dir, outside, desktopDb, bridgeDb } = fixture('same-future');
      symlinkSync(join(outside, 'shared.sqlite'), desktopDb);
      symlinkSync(join(outside, 'shared.sqlite'), bridgeDb);
      refusedFor(dir, desktopHome);
      assert.equal(existsSync(join(dir, 'zcode-acp')), false);
      assert.equal(existsSync(join(outside, 'shared.sqlite')), false, 'the future file was not created');
    });

    test('a desktop link to a future file inside the bridge storage is refused', () => {
      const { desktopHome, dir, desktopDb } = fixture('desktop-future');
      symlinkSync(join(dir, '.zcode', 'cli', 'db', 'db.sqlite'), desktopDb);
      refusedFor(dir, desktopHome);
    });

    test('different future files on each side are fine', () => {
      const { desktopHome, dir, outside, desktopDb, bridgeDb } = fixture('different-future');
      symlinkSync(join(outside, 'desktop.sqlite'), desktopDb);
      symlinkSync(join(outside, 'bridge.sqlite'), bridgeDb);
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
