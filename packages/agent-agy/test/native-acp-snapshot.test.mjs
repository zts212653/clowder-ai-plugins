import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { restoreAgyAcpSnapshot } from '../src/native-acp-snapshot.mjs';

function field(tag, value) {
  const bytes = Buffer.from(value);
  let remaining = bytes.length;
  const header = [tag * 8 + 2];
  while (remaining >= 128) {
    header.push((remaining & 127) | 128);
    remaining >>>= 7;
  }
  header.push(remaining);
  return Buffer.concat([Buffer.from(header), bytes]);
}

test('AGY ACP restores only the trajectory matching its saved workspace binding', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-acp-recovery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyHistoryDirectory = join(root, 'legacy');
  const workspace = join(root, 'work-' + 'fixture'.repeat(16));
  const profileHome = join(root, 'profile');
  const runHome = join(root, 'run');
  for (const directory of [join(legacyHistoryDirectory, 'conversations'), workspace, profileHome, runHome])
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  const nativeSessionId = '95adc460-55c3-420b-b78a-ea2da9c19ede';
  const role = 'fixture-member';
  const source = join(legacyHistoryDirectory, 'conversations', nativeSessionId + '.db');
  const input = { legacyHistoryDirectory, workspace, profileHome, runHome, nativeSessionId, role };
  const binding = { v: 1, carrier: 'agy_acp', cliSessionId: nativeSessionId, agentName: 'cat-cafe-' + role, profileHome, workspaceRoot: workspace };
  const original = new DatabaseSync(source);
  try {
    const workspaceUri = pathToFileURL(workspace).href;
    const protobuf = Buffer.concat([field(1, field(1, workspaceUri)), field(6, nativeSessionId), field(7, workspaceUri)]);
    original.exec('CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);');
    original.prepare('INSERT INTO trajectory_meta VALUES (?)').run(nativeSessionId);
    original.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(protobuf);
  } finally {
    original.close();
  }
  await restoreAgyAcpSnapshot(input, binding);
  const target = join(profileHome, '.gemini/antigravity-cli/conversations', nativeSessionId + '.db');
  assert.equal(existsSync(target), true);
  const restored = new DatabaseSync(target, { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, nativeSessionId);
  } finally {
    restored.close();
  }
  await restoreAgyAcpSnapshot(input, binding);
  const other = join(root, 'other');
  mkdirSync(other);
  await assert.rejects(restoreAgyAcpSnapshot(input, { ...binding, workspaceRoot: other }), /does not match the saved session/);
  assert.equal(existsSync(source), true);
});
