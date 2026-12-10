import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  type MemoryProfileProposalCapturePort,
  type ProfileProposalCaptureInput,
  type ProfileProposalCaptureRecord,
  profileProposalCaptureInputSchema,
  profileProposalCaptureResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import Database from 'better-sqlite3';
import { dispatchProfileProposalCapture } from '../src/operations/profile-proposal-capture.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import { ProfileMemoryLifecycleStore } from '../src/profile/ProfileMemoryLifecycleStore.js';
import { profileRevisionOf } from '../src/profile/profile-revision.js';

const owner = 'profile-owner';
const catId = 'current-model-cat';
const relationshipKey = 'stable-persona';
const threadId = 'profile-thread';
const proposalId = 'profile-proposal';
const cardId = 'historical-profile-card';
const originalOrigin = 'original-source';
const input = {
  targetLayer: 'primer',
  afterContent: 'B',
  rationale: 'Consider 数学之美 and aha',
  signalKind: 'cvo-instructed',
  sourceMessageId: originalOrigin,
  clientRequestId: 'profile-capture-key',
} satisfies ProfileProposalCaptureInput;
const diff = (beforeContent: string) => ({
  beforeRevision: profileRevisionOf(beforeContent),
  afterRevision: profileRevisionOf(input.afterContent),
  identical: false,
  initialWrite: !beforeContent,
  addedLineCount: 1,
  removedLineCount: beforeContent ? 1 : 0,
  hunkCount: 1,
  unifiedDiff: 'fixture diff',
});
type ProfileReader = Parameters<typeof dispatchProfileProposalCapture>[0];

function fixture(profile?: ProfileReader) {
  const calls: string[] = [];
  const control = {
    beforeContent: 'Legacy primer\r\n',
    record: undefined as ProfileProposalCaptureRecord | undefined,
    proposalId: null as string | null,
    originMessageId: originalOrigin,
    targetUnavailable: false,
    markCreated: false,
    failCard: false,
    legacyCardMissing: false,
    reservationChanged: false,
    recovery: 'ready' as Awaited<ReturnType<MemoryProfileProposalCapturePort['confirmProfileCaptureRecovery']>>,
    admission: 'ready' as Awaited<ReturnType<MemoryProfileProposalCapturePort['admitProfileCapture']>>['status'],
  };
  let activeInput: ProfileProposalCaptureInput = input;
  const port: MemoryProfileProposalCapturePort = {
    async admitProfileCapture() {
      calls.push('admit');
      return control.admission === 'ready'
        ? { status: 'ready', originMessageId: control.originMessageId }
        : { status: control.admission };
    },
    async lookupProfileCapture() {
      calls.push('lookup');
      return control.proposalId;
    },
    async readProfileCapture(reference) {
      calls.push('read proposal');
      assert.deepEqual(reference, { proposalId });
      return control.record ? { status: 'owned', proposal: structuredClone(control.record) } : { status: 'missing' };
    },
    async confirmProfileCaptureRecovery(reference) {
      calls.push('saved origin and reservation');
      assert.deepEqual(reference, { proposalId });
      return control.recovery;
    },
    async resolveProfileCapturePrimer() {
      calls.push('persona');
      return { status: 'ready', relationshipKey };
    },
    async reserveProfileCapture() {
      calls.push('reserve');
      control.proposalId = proposalId;
      return { proposalId, reserved: true };
    },
    async createProfileCapture(reference) {
      calls.push('stage');
      assert.equal(reference.proposalId, proposalId);
      if (control.reservationChanged) return { status: 'reservation_changed' };
      assert.equal(control.record, undefined);
      control.beforeContent = reference.beforeContent;
      control.record = {
        proposalId,
        status: 'pending',
        baseContentHash: profileRevisionOf(reference.beforeContent).slice('sha256:'.length),
        createdBy: owner,
        sourceThreadId: threadId,
        sourceCatId: catId,
        targetLayer: activeInput.targetLayer,
        afterContent: activeInput.afterContent,
        rationale: activeInput.rationale,
        signalProvenance: {
          kind: activeInput.signalKind,
          sourceMessageId: control.originMessageId,
          sourceThreadId: threadId,
        },
      };
      control.markCreated = true;
      return { status: 'created', proposalId, proposalStatus: 'pending' };
    },
    async releaseProfileCapture(reference) {
      calls.push('release');
      assert.deepEqual(reference, { proposalId });
      if (!control.record) control.proposalId = null;
    },
    async publishProfileCapture(reference) {
      calls.push('publish');
      assert.deepEqual(reference, { proposalId });
      if (control.failCard) throw new Error('Card acknowledgement lost');
      if (control.legacyCardMissing) return { status: 'legacy_card_unavailable' };
      return { status: 'visible', messageId: cardId, diff: diff(control.beforeContent) };
    },
  };
  return {
    calls,
    control,
    run: async (request: ProfileProposalCaptureInput = input) => {
      activeInput = request;
      return profileProposalCaptureResultSchema.parse(
        await dispatchProfileProposalCapture(
          {
            get(userId, memoryId) {
              assert.equal(userId, owner);
              calls.push('read target ' + memoryId);
              if (control.targetUnavailable) throw new Error('Target unavailable');
              return profile ? profile.get(userId, memoryId) : { id: memoryId, content: control.beforeContent };
            },
          },
          {
            async caller() {
              return { userId: owner, threadId, invocationId: 'callback', viewer: { type: 'cat', catId } };
            },
            async assertCurrent() {},
          },
          () => port,
          { operation: 'profile.propose', input: request },
        ),
      );
    },
  };
}

test('F231 uses the admitted primer, corpus and historical capsule bytes without writing any layer', async (t) => {
  const tempRoot = realpathSync(tmpdir());
  const fixtureRoot = mkdtempSync(join(tempRoot, 'f231-capture-'));
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
    assert.equal(dirname(realpathSync(fixtureRoot)), tempRoot);
    rmSync(fixtureRoot, { recursive: true, force: true });
  });
  const repository = new FileProfileRepository({ dataDir: fixtureRoot });
  const profile = new ProfileMemoryLifecycleStore({ db, repository });
  const coordinates = [
    [
      'primer',
      repository.primerPathForRelationship(owner, relationshipKey),
      'stable primer\r\n',
      'primer:' + relationshipKey,
    ],
    ['corpus', join(repository.profileDir(owner), 'corpus', 'shared-facts.md'), 'shared fact\n', 'corpus'],
    ['capsule', repository.legacyCapsulePath(owner), 'historical capsule\n', 'capsule'],
  ] as const;
  for (const [targetLayer, path, bytes, memoryId] of coordinates) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, 'utf8');
    const f = fixture(profile);
    await f.run({ ...input, targetLayer, expectedRevision: profileRevisionOf(bytes), clientRequestId: undefined });
    assert.equal(f.control.beforeContent, bytes);
    assert.equal(f.control.record?.baseContentHash, profileRevisionOf(bytes).slice('sha256:'.length));
    assert.ok(f.calls.includes('read target ' + memoryId));
    assert.equal(f.calls.includes('persona'), targetLayer === 'primer');
    assert.equal(f.calls.includes('lookup'), false);
    assert.equal(readFileSync(path, 'utf8'), bytes);
  }
});

test('F231 resumes from the saved request before the target, including earlier rows with no base hash', async () => {
  const { calls, control, run } = fixture();
  control.failCard = true;
  await assert.rejects(run, /Card acknowledgement lost/);
  assert.deepEqual(calls.splice(0), [
    'admit',
    'lookup',
    'persona',
    'read target primer:' + relationshipKey,
    'reserve',
    'stage',
    'publish',
  ]);
  assert.ok(control.record);

  control.failCard = false;
  control.targetUnavailable = true;
  control.originMessageId = 'retry-invocation-source';
  control.record.baseContentHash = '';
  const recovered = await run();
  assert.deepEqual(recovered, {
    proposalId,
    status: 'pending',
    messageId: cardId,
    diff: diff(control.beforeContent),
    deduped: true,
  });
  assert.deepEqual(calls.splice(0), ['admit', 'lookup', 'read proposal', 'saved origin and reservation', 'publish']);

  control.legacyCardMissing = true;
  assert.deepEqual(await run(), {
    statusCode: 503,
    proposalId,
    error: 'Legacy profile update card is not visible; retry shortly',
    status: 'retryable',
    retryable: true,
    retryAfter: 1,
  });
  assert.deepEqual(calls.splice(0), ['admit', 'lookup', 'read proposal', 'saved origin and reservation', 'publish']);

  control.admission = 'origin_not_eligible';
  assert.deepEqual(await run(), { statusCode: 409, error: 'origin_not_eligible' });
  assert.deepEqual(calls.splice(0), ['admit']);
  control.admission = 'ready';
  control.record.signalProvenance.sourceThreadId = '';
  assert.deepEqual(await run(), { statusCode: 409, error: 'client_request_conflict' });
  assert.deepEqual(calls, ['admit', 'lookup', 'read proposal']);
});

test('F231 checks the capsule bound and requested revision before reservation and emits only the fresh taste advisory', async () => {
  const { calls, control, run } = fixture();
  const { targetLayer: _omitLayer, ...withoutLayer } = input;
  assert.equal(
    profileProposalCaptureInputSchema.parse({ ...withoutLayer, targetPath: '../wrong' }).targetLayer,
    'primer',
  );
  assert.deepEqual(await run({ ...input, targetLayer: 'capsule', afterContent: '猫'.repeat(301) }), {
    statusCode: 400,
    error: 'invalid_content',
    detail: 'Capsule must contain 1–300 non-whitespace characters',
  });
  assert.deepEqual(calls.splice(0), ['admit', 'lookup']);
  assert.deepEqual(await run({ ...input, targetLayer: 'corpus', expectedRevision: profileRevisionOf('stale prior') }), {
    statusCode: 409,
    error: 'profile_revision_changed',
    recovery: 'read_profile_then_revise',
  });
  assert.deepEqual(calls.splice(0), ['admit', 'lookup', 'read target corpus']);

  control.reservationChanged = true;
  assert.deepEqual(await run(), {
    statusCode: 409,
    error: 'profile_request_reservation_changed',
    recovery: 'retry_same_request',
  });
  assert.deepEqual(calls.splice(0), [
    'admit',
    'lookup',
    'persona',
    'read target primer:' + relationshipKey,
    'reserve',
    'stage',
    'release',
  ]);
  control.reservationChanged = false;
  const created = await run();
  assert.ok('routing_advisory' in created && created.routing_advisory?.reason.includes('"数学之美"'));
  assert.equal(control.markCreated, true);
  assert.equal('routing_advisory' in (await run()), false);
});
