import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MemoryHostPorts } from '../src/host-port.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';

test('recovers committed WAL records on a long Windows path containing a Chinese profile', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-wal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deep = join(dir, 'Users', '测试用户', ...Array(4).fill('长路径ABCDE'.repeat(10)));
  const canonicalPath = join(deep, '记忆.sqlite');
  const eventDbPath = join(deep, '事件.sqlite');
  assert.ok(canonicalPath.length > 260);
  await mkdir(deep, { recursive: true });

  const schema = await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
  const nativeBinding = fileURLToPath(new URL(
    `../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url,
  ));
  const driver = import.meta.resolve('better-sqlite3');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const [driver, path, nativeBinding] = process.argv.slice(1);
    const { default: Database } = await import(driver);
    const db = new Database(path, { nativeBinding });
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec(${JSON.stringify(schema)});
    db.exec("INSERT INTO schema_version VALUES (84, '2026-12-10'); CREATE TABLE recovery_marker(value TEXT); INSERT INTO recovery_marker VALUES ('已提交');");
    db.exec("BEGIN; INSERT INTO recovery_marker VALUES ('未提交')");
    process.exit(0);
  `, driver, toNamespacedPath(canonicalPath), nativeBinding], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  assert.ok((await stat(`${canonicalPath}-wal`)).size > 0, 'fixture exited without closing or checkpointing');

  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath, storageFormat: 1 },
    memoryData: { dataDir: deep, eventDbPath },
    memoryEmbedding: {},
  } as MemoryHostPorts);
  try {
    assert.deepEqual(storage.db.prepare('SELECT value FROM recovery_marker').pluck().all(), ['已提交']);
    assert.equal(storage.db.prepare('SELECT vec_distance_L2(?, ?)').pluck().get('[0,0]', '[3,4]'), 5);
    await storage.runWrite(() => storage.db.exec("INSERT INTO recovery_marker VALUES ('恢复后')"));
    assert.ok((await stat(eventDbPath)).isFile(), 'long-path event database was opened');
  } finally {
    await storage.close();
  }
});
