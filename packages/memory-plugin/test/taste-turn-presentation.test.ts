import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TurnInitPayload, TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import { isTurnInitResult } from '@clowder-ai/plugin-contract/lifecycle-hooks';
import { cueDrillResultSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { EXPLICIT_APPROVED_TASTE_TRIGGERS } from '../src/cue/ExplicitApprovedTasteTriggerCatalog.js';
import { MemoryCueDrillHandleService } from '../src/cue/MemoryCueDrillHandleService.js';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { CanonicalTasteMemoryCueSource } from '../src/cue/sources/TasteMemoryCueSource.js';
import { createTasteTurnPresentation } from '../src/cue/taste-turn-presentation.js';
import type { MemoryHostPorts } from '../src/host-port.js';
import { fakeKv, host, manifest } from './host-fixture.js';

const ownerUserId = 'owner';
const catId = 'reviewer';
const threadId = 'thread';
const invocationId = 'turn';
const scope = { ownerUserId, threadId, invocationId };
const observedAt = 42_000;
const sourceText = [
  '---',
  'when: 2026-11-11',
  'quotes: ["approved fixture"]',
  'scene: "Fixture Taste advice"',
  'tags: ["ELI5", "HTML富文本", "可视化优先"]',
  'privacy: public',
  'catId: reviewer',
  'proposalId: approved',
  '---',
  '',
].join('\n');

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memory-taste-turn-'));
  const sourceFile = join(root, EXPLICIT_APPROVED_TASTE_TRIGGERS[0].sourcePath);
  mkdirSync(dirname(sourceFile), { recursive: true });
  writeFileSync(sourceFile, sourceText);
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const taste = new CanonicalTasteMemoryCueSource(
    { canonicalRoot: () => root, approvalLockKey: () => root },
    ownerUserId,
  );
  const episodes = new MemoryCueEpisodeStore(db);
  const handles = new MemoryCueDrillHandleService(Buffer.alloc(32, 13), episodes);
  const runtime = createTasteTurnPresentation({
    taste,
    episodes,
    handles,
    runWrite: async (write) => write(),
    now: () => observedAt,
  });
  t.after(() => {
    runtime.close();
    db.close();
    unlinkSync(sourceFile);
    rmdirSync(dirname(sourceFile));
    rmdirSync(join(root, 'docs', 'taste'));
    rmdirSync(join(root, 'docs'));
    rmdirSync(root);
  });
  const caller: PluginActionContext = {
    userId: ownerUserId,
    catId,
    threadId,
    invocationId,
    originTriggerMessageId: 'owner-message',
    async assertCurrent() {},
  };
  const input: TurnInitPayload = {
    ...scope,
    catId,
    sessionEpoch: 2,
    triggerMessage: { id: 'owner-message', text: 'Please explain ELI5.', origin: 'human' },
    presentation: { phase: 'prepare_presentation', attemptRef: 'owner-turn-attempt' },
    presentationBudget: { maxChars: 2000, maxFragments: 3 },
    recentMessageRefs: ['owner-message'],
  };
  const settleInput = (opaqueRef: string): TurnProviderSettlePayload => ({
    ...scope,
    catId,
    sessionEpoch: 2,
    phase: 'settle_presentation',
    attemptRef: 'owner-turn-attempt',
    delivery: { generationId: 'provider-generation', occurredAt: observedAt + 10 },
    deliveredRefs: [opaqueRef],
  });
  const eventCount = () =>
    db.prepare("SELECT count(*) FROM memory_cue_events WHERE consumption_outcome = 'presented'").pluck().get();
  return { caller, input, settleInput, eventCount, handles, runtime, sourceFile };
}

test('exact Owner ELI5 gets a content-free Taste pointer and only its provider receipt unlocks the handle', async (t) => {
  const { input, caller, runtime, settleInput, eventCount, handles } = fixture(t);
  assert.equal(await runtime.prepare(input, { ...caller, userId: 'wrong-owner' }), undefined);
  assert.equal(await runtime.prepare(input, { ...caller, originTriggerMessageId: 'other-message' }), undefined);
  for (const origin of ['cat', 'connector', 'system'] as const) {
    assert.equal(
      await runtime.prepare({ ...input, triggerMessage: { ...input.triggerMessage, origin } }, caller),
      undefined,
    );
  }
  assert.equal(
    await runtime.prepare(
      {
        ...input,
        triggerMessage: { ...input.triggerMessage, text: '[对话历史增量]\nELI5\n[/对话历史]\n普通回答' },
      },
      caller,
    ),
    undefined,
  );
  assert.equal(
    await runtime.prepare({ ...input, presentationBudget: { maxChars: 10, maxFragments: 1 } }, caller),
    undefined,
  );
  const plan = await runtime.prepare(input, caller);
  assert.equal(isTurnInitResult({ fragments: [], presentationPlan: plan }), true);
  assert.ok(plan);
  assert.equal(plan.offers.length, 1);
  const [offer] = plan.offers;
  const pointer = offer.envelope.segments.pointer;
  assert.ok(pointer?.includes('Drill before responding'));
  assert.ok(!pointer?.includes('approved fixture'));
  const line = pointer?.split('\n').find((entry) => entry.startsWith('ReadRef: '));
  assert.ok(line);
  const { handle } = JSON.parse(line.slice('ReadRef: '.length)) as { handle: string };
  assert.deepEqual(handles.verify(handle, scope, observedAt, catId), { ok: false, reason: 'presentation_required' });

  const proof = settleInput(offer.opaqueRef);
  const empty = { settledRefs: [] };
  assert.deepEqual(await runtime.settle({ ...proof, delivery: undefined }, caller), empty);
  assert.deepEqual(await runtime.settle({ ...proof, deliveredRefs: ['unselected-slot'] }, caller), empty);
  assert.deepEqual(await runtime.settle({ ...proof, sessionEpoch: input.sessionEpoch + 1 }, caller), empty);
  assert.deepEqual(await runtime.settle(proof, { ...caller, catId: 'other-cat' }), empty);
  assert.equal(eventCount(), 0);
  assert.deepEqual(await runtime.settle(proof, caller), { settledRefs: [offer.opaqueRef] });
  assert.equal(eventCount(), 1);
  assert.equal(handles.verify(handle, scope, observedAt + 10, catId).ok, true);
  assert.equal(handles.verify(handle, scope, observedAt + 10, 'other-cat').ok, false);
  assert.deepEqual(await runtime.settle(proof, caller), empty);
  assert.equal(eventCount(), 1);
});

test('corrected, expired or ended Taste offers cannot create delivery receipts', async (t) => {
  const { input, caller, runtime, settleInput, eventCount, sourceFile } = fixture(t);
  const plan = await runtime.prepare(input, caller);
  assert.ok(plan);
  assert.equal(plan.offers.length, 1);
  const [offer] = plan.offers;
  const proof = settleInput(offer.opaqueRef);
  const empty = { settledRefs: [] };
  assert.deepEqual(
    await runtime.settle(
      {
        ...proof,
        delivery: { generationId: 'late', occurredAt: offer.expiresAt },
      },
      caller,
    ),
    empty,
  );
  writeFileSync(sourceFile, sourceText.replace('approved fixture', 'corrected fixture'));
  assert.deepEqual(await runtime.settle(proof, caller), empty);

  const revised = await runtime.prepare(input, caller);
  assert.ok(revised);
  assert.equal(revised.offers.length, 1);
  const [updated] = revised.offers;
  runtime.ended({ ...scope, catId }, caller);
  assert.deepEqual(await runtime.settle(settleInput(updated.opaqueRef), caller), empty);
  runtime.close();
  assert.equal(await runtime.prepare(input, caller), undefined);
  assert.equal(eventCount(), 0);
});

test('module turn opening settles exact Taste receipt before an ordinary owner invocation can drill', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-module-taste-turn-'));
  let stop: (() => void | Promise<void>) | undefined;
  t.after(async () => {
    await stop?.();
    rmSync(root, { recursive: true, force: true });
  });
  const sourcePath = join(root, EXPLICIT_APPROVED_TASTE_TRIGGERS[0].sourcePath);
  mkdirSync(dirname(sourcePath), { recursive: true });
  writeFileSync(sourcePath, sourceText);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '--quiet', '--initial-branch=main');
  git('add', '--', EXPLICIT_APPROVED_TASTE_TRIGGERS[0].sourcePath);
  git(
    '-c',
    'user.name=Taste fixture',
    '-c',
    'user.email=taste-fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  );
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  const db = join(root, 'evidence.sqlite');
  const historical = new Database(db);
  historical.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  historical.exec("INSERT INTO schema_version VALUES (84, '2026-11-30')");
  historical.close();
  const fixtureHost = host(fakeKv().port, db, root) as ReturnType<typeof host> & Pick<MemoryHostPorts, 'memorySource'>;
  let consumer = catId;
  const ports = {
    ...fixtureHost,
    dataPath: root,
    memoryData: { dataDir: root, eventDbPath: ':memory:', tasteProjectRoot: root, tasteOwnerUserId: ownerUserId },
    memorySource: {
      ...fixtureHost.memorySource,
      async caller() {
        return { userId: ownerUserId, viewer: { type: 'cat' as const, catId: consumer }, threadId, invocationId };
      },
    },
  };
  const active = await createMemoryPluginModule().create(manifest).start(ports);
  stop = () => active.stop({ reason: 'fixture-complete' });

  const caller: PluginActionContext = {
    userId: ownerUserId,
    catId,
    threadId,
    invocationId,
    originTriggerMessageId: 'owner-message',
    async assertCurrent() {},
  };
  const open = active.actions['memory.turnOpening'];
  assert.ok(open);
  const dispatch = active.actions['memory.dispatch'];
  assert.ok(dispatch);
  const attemptRef = 'module-attempt';
  const result = await open(
    {
      ...scope,
      catId,
      sessionEpoch: 2,
      triggerMessage: { id: 'owner-message', text: 'Please explain ELI5.', origin: 'human' },
      presentation: { phase: 'prepare_presentation', attemptRef },
      presentationBudget: { maxChars: 2000, maxFragments: 3 },
      recentMessageRefs: [],
    },
    caller,
  );
  assert.ok(isTurnInitResult(result));
  assert.ok(result.presentationPlan);
  assert.equal(result.presentationPlan.offers.length, 1);
  const [offer] = result.presentationPlan.offers;
  const ref = offer.envelope.segments.pointer?.split('\n').find((line) => line.startsWith('ReadRef: '));
  assert.ok(ref);
  const { handle } = JSON.parse(ref.slice('ReadRef: '.length)) as { handle: string };
  const drill = () => dispatch({ operation: 'cue.drill', input: { handle, requestId: 'owner-read' } }, caller);
  assert.deepEqual(await drill(), { status: 409, error: 'presentation_required' });
  assert.deepEqual(await dispatch({ operation: 'cue.prepare', input: { activity: 'html', query: 'ELI5' } }, caller), {
    status: 'not_available',
    delivery: 'unknown',
    pointers: [],
  });

  const receipt: TurnProviderSettlePayload = {
    ...scope,
    catId,
    sessionEpoch: 2,
    phase: 'settle_presentation',
    attemptRef,
    deliveredRefs: [offer.opaqueRef],
    delivery: {
      generationId:
        'sha256:' +
        createHash('sha256')
          .update(offer.envelope.segments.pointer ?? '')
          .digest('hex'),
      occurredAt: Date.now(),
    },
  };
  assert.deepEqual(await open({ ...receipt, deliveredRefs: [...receipt.deliveredRefs, 'unknown-slot'] }, caller), {
    settledRefs: [],
  });
  assert.deepEqual(await drill(), { status: 409, error: 'presentation_required' });
  assert.deepEqual(
    await open({ ...receipt, delivery: { generationId: 'opaque-request-id', occurredAt: Date.now() } }, caller),
    { settledRefs: [] },
  );
  assert.deepEqual(await open(receipt, caller), { settledRefs: [offer.opaqueRef] });
  consumer = 'foreign-cat';
  assert.deepEqual(await drill(), { status: 404, error: 'not_available' });
  consumer = catId;
  const drilled = cueDrillResultSchema.parse(await drill());
  assert.equal(drilled.status, 'ok');
  assert.match(JSON.stringify(drilled), /approved fixture/);
  const applied = await dispatch(
    { operation: 'cue.outcome', input: { handle, requestId: 'claim-applied', outcome: 'applied' } },
    caller,
  );
  assert.deepEqual(applied, { status: 409, error: 'application_evidence_required' });
});
