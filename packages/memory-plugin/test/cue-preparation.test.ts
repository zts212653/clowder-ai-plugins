import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { cueDrillResultSchema, cueHandleIssuer, cueOutcomeResultSchema, cuePrepareResultSchema, PLUGIN_CUE_HANDLE_PREFIX } from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';

import type { MemoryHostPorts } from '../src/host-port.js';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { EXPLICIT_APPROVED_TASTE_TRIGGERS } from '../src/cue/ExplicitApprovedTasteTriggerCatalog.js';
import { OwnerPreparationSources } from '../src/cue/preparation/OwnerPreparationSources.js';
import { CanonicalTasteMemoryCueSource } from '../src/cue/sources/TasteMemoryCueSource.js';
import { createPreparedCueTools } from '../src/operations/cue-tools.js';
import { TasteMemoryLifecycleStore } from '../src/taste/TasteMemoryLifecycleStore.js';

test('prepared Taste stays plugin-owned while legacy presented cues are enabled', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cue-prepared-'));
  const file = join(directory, 'evidence.sqlite');
  const tastePath = join(directory, EXPLICIT_APPROVED_TASTE_TRIGGERS[0].sourcePath);
  const initial = '---\nwhen: 2026-11-11\nquotes: ["approved"]\nscene: "test"\ntags: ["ELI5","HTML富文本","可视化优先"]\nprivacy: public\ncatId: reviewer\nproposalId: approved\n---\n';
  mkdirSync(dirname(tastePath), { recursive: true });
  writeFileSync(tastePath, initial);
  const historical = new Database(file, { nativeBinding: memorySqliteBinding() });
  historical.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  historical.exec("INSERT INTO schema_version VALUES (84, '2026-11-30')");
  historical.close();
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: file, storageFormat: 1 },
    memoryData: { dataDir: directory, eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(async () => {
    await storage.close();
    unlinkSync(file);
    unlinkSync(tastePath);
    rmdirSync(dirname(tastePath));
    rmdirSync(dirname(dirname(tastePath)));
    rmdirSync(join(directory, 'docs'));
    rmdirSync(directory);
  });
  let html = false;
  let catId = 'reviewer';
  let invocationId = 'turn';
  let epoch = 2;
  let time = Date.now();
  const source = {
    async caller() { return { userId: 'owner', viewer: { type: 'cat' as const, catId }, invocationId,
      threadId: 'thread', triggerMessageId: 'trigger' }; },
    async assertCurrent() {},
  };
  const taste = new CanonicalTasteMemoryCueSource({ canonicalRoot: () => directory, approvalLockKey: () => directory },
    'owner', new TasteMemoryLifecycleStore(storage.db));
  const tools = await createPreparedCueTools(storage, source, {
    async currentWorkPreparationScope() { return { sourceMessageId: 'trigger', contextEpoch: epoch, projectPath: directory }; },
    async hasAuthoredHtmlWidget() { return html; },
    sources: new OwnerPreparationSources({ taste }),
    now: () => time,
    native: {
      requestReceivedAt: () => time,
      issuePreparedHandle: () => assert.fail('Prepared handle must be issued by the plugin'),
      verifyCueHandle() { return assert.fail('Plugin and unknown handles must never reach the legacy signer'); },
      async readCueSource() { return assert.fail('Prepared cue source must be read by the plugin'); },
      async hasCueApplicationEvidence() { return assert.fail('Prepared Taste uses the current authored widget fact'); },
    },
  });

  const prepare = (query: string) => tools.dispatch({ operation: 'cue.prepare', input: { activity: 'html', query } }).then(cuePrepareResultSchema.parse);
  const read = ({ handle, expectedRevision }: { handle: string; expectedRevision: string }) =>
    tools.dispatch({ operation: 'cue.drill', input: { handle, expectedRevision, requestId: 'drill' } }).then(cueDrillResultSchema.parse);
  const settle = (handle: string) =>
    tools.dispatch({ operation: 'cue.outcome', input: { handle, outcome: 'applied', requestId: 'settle' } }).then(cueOutcomeResultSchema.parse);
  const actual = storage.db.prepare('SELECT consumption_outcome AS outcome FROM memory_cue_events ORDER BY rowid');
  const noClosedTrigger = await prepare('An ordinary HTML widget');
  assert.deepEqual(noClosedTrigger.pointers, []);
  const prepared = await prepare('Explain ELI5');
  assert.equal(prepared.status, 'ok');
  assert.equal(prepared.delivery, 'unknown');
  assert.equal(prepared.pointers.length, 1);
  const { handle, expectedRevision } = prepared.pointers[0]!.readRef;
  assert.ok(handle.startsWith(PLUGIN_CUE_HANDLE_PREFIX + '.'));
  assert.equal(cueHandleIssuer(handle), 'plugin');
  assert.equal(cueHandleIssuer('mch1.original'), 'host');
  assert.equal(cueHandleIssuer('mchp1-extra.original'), null);
  assert.deepEqual(await read({ handle: handle + '.extra', expectedRevision }), { status: 404, error: 'not_available' });
  assert.deepEqual(await read({ handle: 'unknown.handle', expectedRevision }), { status: 404, error: 'not_available' });
  assert.deepEqual(actual.all(), []);
  assert.deepEqual(await settle(handle), { status: 409, error: 'presentation_required' });

  catId = 'other';
  assert.deepEqual(await read({ handle, expectedRevision }), { status: 404, error: 'not_available' });
  catId = 'reviewer';
  assert.deepEqual(await read({ handle, expectedRevision: 'bad' }),
    { status: 409, error: 'source_revision_changed', retryable: false });
  const readback = await read({ handle, expectedRevision });
  assert.equal(readback.status, 'ok');
  assert.match(JSON.stringify(readback.payload), /approved/);
  assert.deepEqual(actual.all(), [{ outcome: 'presented' }, { outcome: 'drilled' }]);
  assert.deepEqual(await settle(handle), { status: 409, error: 'application_evidence_required' });
  html = true;
  time += 301_000;
  const settled = await settle(handle);
  assert.equal(settled.status, 'recorded');
  assert.equal(settled.settlement, 'late_after_drill');
  const retry = await settle(handle);
  assert.equal(retry.status, 'recorded');
  assert.deepEqual(retry.outcomeRef, settled.outcomeRef);
  assert.deepEqual(actual.all(), [{ outcome: 'presented' }, { outcome: 'drilled' }, { outcome: 'applied' }]);

  invocationId = 'turn2';
  epoch++;
  const another = await prepare('Explain ELI5');
  assert.equal(another.status, 'ok');
  writeFileSync(tastePath, initial.replace('approved"]', 'changed"]'));
  assert.deepEqual(await read(another.pointers[0]!.readRef), { status: 404, error: 'not_available' });
  assert.equal(storage.db.prepare("SELECT COUNT(*) FROM memory_cue_events WHERE invalidation_reason='source_corrected'").pluck().get(), 1);
  assert.equal(storage.db.prepare("SELECT COUNT(*) FROM memory_cue_events WHERE invocation_id='turn2' AND axis='consumption'").pluck().get(), 0);
});
