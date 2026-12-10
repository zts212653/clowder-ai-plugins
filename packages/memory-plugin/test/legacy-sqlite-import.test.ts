import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { installMemorySqlite } from '../dist/legacy-sqlite-import.js';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { FileProfileRepository } from '../dist/profile/FileProfileRepository.js';
import { TasteMemoryReader } from '../dist/taste/TasteMemoryReader.js';
import { FileTasteRepository } from '../dist/taste/TasteRepository.js';
import { formatVignette } from '../dist/taste/writeVignette.js';
import type { MemoryHostPorts } from '../src/host-port.js';

const nativeBinding = memorySqliteBinding();
const scratchRoot = await realpath(tmpdir());
const data = (db: Database.Database) => db.prepare('SELECT value FROM verification ORDER BY value').pluck().all();

test('adopts the evidence WAL and Event database once without opening the source files for writing', async () => {
  const source = await mkdtemp(join(scratchRoot, 'memory-adoption-source-'));
  const install = await mkdtemp(join(scratchRoot, 'memory-adoption-install-'));
  const evidence = join(source, 'legacy-evidence.sqlite');
  const event = join(source, 'legacy-event.sqlite');
  const evidenceWriter = new Database(evidence, { nativeBinding });
  const eventWriter = new Database(event, { nativeBinding });
  try {
    evidenceWriter.pragma('journal_mode=WAL');
    evidenceWriter.pragma('wal_autocheckpoint=0');
    evidenceWriter.exec('CREATE TABLE verification(value); INSERT INTO verification VALUES (42)');
    eventWriter.exec('CREATE TABLE verification(value); INSERT INTO verification VALUES (7)');
    const entries = (await readdir(source)).sort();
    const before = await Promise.all(entries.map((entry) => readFile(join(source, entry))));
    assert.ok(entries.includes('legacy-evidence.sqlite-wal'));

    const owned = await installMemorySqlite(install, evidence, event);
    assert.equal(owned.evidence, join(install, 'evidence.sqlite'));
    assert.equal(owned.events, join(install, 'event-memory.sqlite'));
    assert.deepEqual((await readdir(source)).sort(), entries);
    assert.deepEqual(await Promise.all(entries.map((entry) => readFile(join(source, entry)))), before);

    const privateEvidence = new Database(owned.evidence, { nativeBinding });
    const privateEvent = new Database(owned.events, { nativeBinding });
    try {
      assert.deepEqual(data(privateEvidence), [42]);
      assert.deepEqual(data(privateEvent), [7]);
      privateEvidence.exec('INSERT INTO verification VALUES (43)');
      evidenceWriter.exec('INSERT INTO verification VALUES (89)');
      assert.deepEqual(await installMemorySqlite(install, evidence, event), owned);
      assert.deepEqual(data(privateEvidence), [42, 43]);
      assert.deepEqual(data(evidenceWriter), [42, 89]);
    } finally {
      privateEvent.close();
      privateEvidence.close();
    }
    assert.deepEqual((await readdir(install)).sort(), ['event-memory.sqlite', 'evidence.sqlite']);
  } finally {
    eventWriter.close();
    evidenceWriter.close();
  }
});

test('a fresh installation provisions evidence and event state inside its private directory', async () => {
  const root = await mkdtemp(join(scratchRoot, 'memory-adoption-empty-'));
  const install = join(root, 'owned');
  const ports = {
    memoryDatabase: { canonicalPath: join(root, 'missing.sqlite'), storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:' },
  } as MemoryHostPorts;
  const storage = await openMemoryStorage(ports, install);
  try {
    assert.equal(storage.db.name, join(install, 'evidence.sqlite'));
    assert.equal(storage.db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 84);
    assert.deepEqual(storage.events.listEvents(), []);
  } finally {
    await storage.close();
  }
  assert.deepEqual(await readdir(root), ['owned']);
  assert.deepEqual((await readdir(install)).sort(), ['distilled-truths', 'event-memory.sqlite', 'evidence.sqlite', 'library']);
});

test('takes private custody of historic Profile, Library, Global Knowledge and sensitive Taste', async () => {
  const root = await mkdtemp(join(scratchRoot, 'memory-adoption-library-'));
  const source = join(root, 'old');
  const install = join(root, 'owned');
  const profile = join(source, 'profiles', 'owner', 'capsule.md');
  const vignette = join(source, 'private', 'taste', 'historic.md');
  const global = join(source, 'global_knowledge.sqlite');
  const diary = join(source, 'library', 'world-diary', 'evidence.sqlite');
  const personal = join(source, 'library', 'domain-personal-memory', 'evidence.sqlite');
  const oldMarker = join(source, 'docs', 'markers', 'historic.yaml');
  for (const path of [profile, vignette, diary, personal, oldMarker]) await mkdir(dirname(path), { recursive: true });
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', source], { windowsHide: true });
  await writeFile(profile, 'legacy profile bytes');
  const marker = 'id: historic\nstatus: needs_review\nsource: fixture\ncreated_at: 2026-01-01\ncontent: historical\n';
  await writeFile(oldMarker, marker);
  const vignetteContent = formatVignette({
    id: 'historic-taste', catId: 'codex', scene: 'Historic sensitive vignette',
    quote: 'Keep the original scope', tags: ['fixture'], dimension: 'visual-quality', privacy: 'sensitive', createdAt: 1_700_000_000_000,
  });
  await writeFile(vignette, vignetteContent);
  for (const [value, path] of [global, diary, personal].entries()) {
    const fixture = new Database(path, { nativeBinding });
    fixture.exec('CREATE TABLE verification(value)');
    fixture.prepare('INSERT INTO verification VALUES (?)').run(value);
    fixture.close();
  }
  const ports = {
    memoryDatabase: { canonicalPath: join(source, 'missing.sqlite'), storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: source, eventDbPath: ':memory:', globalDbPath: global, tasteProjectRoot: source, tasteOwnerUserId: 'owner',
      projectIndex: { docsRoot: join(source, 'docs'), ownerUserId: 'owner' } },
  } as MemoryHostPorts;
  const first = await openMemoryStorage(ports, install);
  const installedProfile = join(first.data.dataDir, 'profiles', 'owner', 'capsule.md');
  const installedVignette = join(first.data.tastePrivateRoot!, 'private', 'taste', 'historic.md');
  const installedMarker = join(first.data.dataDir, 'markers', 'historic.yaml');
  try {
    assert.equal(first.data.dataDir, install);
    assert.equal(first.data.globalDbPath, join(install, 'global_knowledge.sqlite'));
    const profileRepository = new FileProfileRepository({ dataDir: first.data.dataDir });
    assert.equal(profileRepository.readCapsule('owner')?.content, 'legacy profile bytes');
    const tasteReader = new TasteMemoryReader(new FileTasteRepository(source, first.data.tastePrivateRoot), 'owner');
    const privateVignette = await tasteReader.read({ ownerUserId: 'owner', sourcePath: 'private/taste/historic.md' });
    assert.equal(privateVignette?.payload.scene, 'Historic sensitive vignette');
    assert.equal(await tasteReader.read({ ownerUserId: 'other', sourcePath: 'private/taste/historic.md' }), null);
    assert.equal(await readFile(installedVignette, 'utf8'), vignetteContent);
    const ownedDbs = [first.data.globalDbPath!, join(install, 'library', 'world-diary', 'evidence.sqlite'), join(install, 'library', 'domain-personal-memory', 'evidence.sqlite')];
    for (const [value, path] of ownedDbs.entries()) {
      const collected = new Database(path, { readonly: true, nativeBinding });
      try { assert.deepEqual(data(collected), [value]); } finally { collected.close(); }
    }
    await writeFile(installedProfile, 'updated private profile');
    assert.equal(await readFile(installedMarker, 'utf8'), marker);
    await writeFile(installedMarker, marker.replace('needs_review', 'approved'));
  } finally {
    await first.close();
  }
  assert.equal(await readFile(profile, 'utf8'), 'legacy profile bytes');
  const restarted = await openMemoryStorage(ports, install);
  try {
    assert.equal(await readFile(installedProfile, 'utf8'), 'updated private profile');
    assert.equal(await readFile(vignette, 'utf8'), vignetteContent);
    assert.equal(await readFile(installedVignette, 'utf8'), vignetteContent);
    assert.equal(await readFile(installedMarker, 'utf8'), marker.replace('needs_review', 'approved'));
    assert.equal(await readFile(oldMarker, 'utf8'), marker);
  } finally {
    await restarted.close();
  }
});
