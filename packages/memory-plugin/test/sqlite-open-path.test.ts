import assert from 'node:assert/strict';
import test from 'node:test';
import { sqliteOpenPath } from '../dist/open-memory-storage.js';

test('the in-memory sentinel is never resolved against the current directory', () => {
  // Windows `path.toNamespacedPath(':memory:')` produces a real file path and
  // makes better-sqlite3 fail with SQLITE_CANTOPEN.
  assert.equal(sqliteOpenPath(':memory:'), ':memory:');
});

test('short absolute paths keep their plain name', () => {
  const path = process.platform === 'win32' ? 'C:\\Temp\\memory\\evidence.sqlite' : '/tmp/memory/evidence.sqlite';
  assert.equal(sqliteOpenPath(path), path);
});

test('only long Windows paths receive the namespaced prefix', () => {
  const path = 'C:\\' + 'a'.repeat(300) + '.sqlite';
  assert.equal(sqliteOpenPath(path).startsWith('\\\\?\\'), process.platform === 'win32');
});
