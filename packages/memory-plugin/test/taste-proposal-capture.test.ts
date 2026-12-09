import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  type MemoryTasteProposalCapturePort,
  type TasteCaptureCreate,
  type TasteCaptureRecord,
  tasteCaptureCreateSchema,
  tasteProposalCaptureResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { createTasteProposalCaptureDispatcher } from '../src/operations/taste-proposal-capture.js';
import { TasteMemoryReader } from '../src/taste/TasteMemoryReader.js';

const owner = 'owner';
const catId = 'watcher';
const originalThread = 'original-thread';
const originalMessage = 'original-message';
const proposalId = 'proposal-fixture';
const normal = {
  scene: 'A precise scene', quote: 'A literal quote', takeaway: 'A hypothesis',
  tags: ['truth'], dimension: 'cognitive-honesty', privacy: 'public', clientRequestId: 'request-normal',
};
const operation = (input: unknown) => ({ operation: 'taste.propose', input });

function fixture(reader?: Pick<TasteMemoryReader, 'read'>) {
  let threadId = originalThread;
  let admission: Awaited<ReturnType<MemoryTasteProposalCapturePort['admitTasteCapture']>> = {
    status: 'ready', originMessageId: originalMessage,
  };
  let stored: TasteCaptureRecord | null = null;
  let reservation: string | null = null;
  let originCurrent = true;
  let failCreate: 'before' | 'after' | undefined;
  let race = false;
  const calls: string[] = [];
  const writes: TasteCaptureCreate[] = [];
  const native: MemoryTasteProposalCapturePort = {
    async admitTasteCapture() { calls.push('admit'); return admission; },
    async lookupTasteCapture() { calls.push('lookup'); return reservation; },
    async reserveTasteCapture() {
      calls.push('reserve');
      reservation = proposalId;
      return { proposalId, reserved: !race };
    },
    async readTasteCapture(reference) {
      assert.equal(reference.proposalId, proposalId);
      calls.push('read');
      return stored && { ...stored };
    },
    async createTasteCapture(input) {
      calls.push('create');
      if (failCreate === 'before') throw new Error('create failed');
      const { proposalId: id, clientRequestId: _id, ...attrs } = tasteCaptureCreateSchema.parse(input);
      writes.push(input);
      stored = {
        ...attrs, id, userId: owner, catId, threadId, createdAt: 200, status: 'pending', publicationState: 'staged',
      };
      if (failCreate === 'after') throw new Error('create result lost');
      return { ...stored };
    },
    async releaseTasteCapture(reference) {
      assert.equal(reference.proposalId, proposalId);
      calls.push('release');
      if (!stored) reservation = null;
    },
    async isTasteCaptureOriginCurrent() { calls.push('origin'); return originCurrent; },
    async publishTasteCapture() {
      assert.ok(stored);
      assert.ok(stored.publicationState === 'staged' || stored.publicationState === 'anchored');
      calls.push('publish');
      stored.publicationState = 'anchored';
    },
  };
  const dispatch = createTasteProposalCaptureDispatcher({
    async caller() { return { userId: owner, viewer: { type: 'cat', catId }, threadId, invocationId: 'callback' }; },
    async assertCurrent() {},
  }, native, reader);
  return {
    dispatch: (input: unknown) => dispatch(operation(input)).then((result) => tasteProposalCaptureResultSchema.parse(result)),
    calls, writes,
    denyOrigin() { originCurrent = false; },
    setThread(value: string) { threadId = value; },
    setAdmission(value: typeof admission) { admission = value; },
    setFailCreate(value: typeof failCreate) { failCreate = value; },
    simulateReservationRace() { race = true; },
  };
}

test('Taste capture binds the authenticated origin and stages an owner-review card before deduped replay', async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch({ ...normal, sourceMessageId: 'spoofed' }), {
    statusCode: 400, error: 'sourceMessageId must match the authenticated invocation origin',
  });
  assert.deepEqual(f.calls, ['admit', 'lookup']);
  assert.deepEqual(await f.dispatch(normal), { proposalId, status: 'pending' });
  assert.equal(f.writes[0].sourceMessageId, originalMessage);
  assert.equal(f.writes[0].privacy, 'public');
  assert.deepEqual(await f.dispatch(normal), { proposalId, status: 'pending', deduped: true });
  assert.deepEqual(f.calls, ['admit', 'lookup', 'admit', 'lookup', 'reserve', 'create', 'publish', 'admit', 'lookup', 'read', 'origin', 'publish']);
  assert.deepEqual(await f.dispatch({ ...normal, quote: 'Different request' }), { statusCode: 409, error: 'client_request_conflict' });
  f.denyOrigin();
  assert.deepEqual(await f.dispatch(normal), { statusCode: 409, error: 'origin_not_eligible' });
});

test('Taste capture recovers durable staged identity, protects its original thread, and preserves retry headers', async () => {
  const f = fixture();
  f.setFailCreate('after');
  await assert.rejects(f.dispatch(normal), /create result lost/);
  assert.deepEqual(f.calls, ['admit', 'lookup', 'reserve', 'create', 'release']);
  f.setThread('other');
  assert.deepEqual(await f.dispatch(normal), {
    statusCode: 409, status: 'origin_thread_required',
    error: 'Staged proposal recovery must run in its original thread', sourceThreadId: originalThread,
  });
  f.setThread(originalThread);
  assert.deepEqual(await f.dispatch(normal), { proposalId, status: 'pending', recovered: true });
  assert.equal(f.writes.length, 1);

  const race = fixture();
  race.simulateReservationRace();
  assert.deepEqual(await race.dispatch(normal), {
    statusCode: 503, status: 'retryable', retryAfter: 1,
    error: 'Proposal reservation is in flight; retry the same request',
  });
  assert.deepEqual(race.calls, ['admit', 'lookup', 'reserve', 'read']);

  const stale = fixture();
  stale.setAdmission({ status: 'stale_ignored' });
  assert.deepEqual(await stale.dispatch(normal), { status: 'stale_ignored' });
  assert.deepEqual(stale.calls, ['admit']);
});

test('Taste correction reads canonical public/private revisions and preserves the original visibility and unmodified content', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'taste-capture-private-'));
  const privatePath = 'private/taste/fixture.md';
  const publicPath = 'docs/taste/vignettes/fixture.md';
  const file = join(root, privatePath);
  const vignette = (privacy: string) => [
    '---', 'when: "2026-10-06"', 'quotes: ["stored quote","second quote"]', 'scene: "Source scene"',
    'tags: ["truth"]', 'dimension: cognitive-honesty', 'takeaway: "Original hypothesis"', 'privacy: ' + privacy, '---',
  ].join('\n');
  const hidden = vignette('sensitive');
  const published = vignette('public');
  const revision = (bytes: string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, hidden, 'utf8');
  t.after(() => {
    rmSync(file);
    rmdirSync(dirname(file));
    rmdirSync(join(root, 'private'));
    rmdirSync(root);
  });
  const reader = new TasteMemoryReader({
    canonicalRoot: () => root,
    approvalLockKey: () => 'taste-capture-fixture',
    async publishedSnapshot() {
      return { async read(path) { return path === publicPath ? published : null; }, async list() { return [publicPath]; } };
    },
  }, owner);
  const correct = (sourcePath: string, bytes: string) => ({
    clientRequestId: 'taste-correction:abcdef01-0123-4567-abcd-987654321abc',
    target: {
      sourceAnchor: 'taste-vignette:' + sourcePath, expectedRevision: revision(bytes),
      reason: 'outdated', suggestedPatch: { quotes: [], takeaway: null, scene: 'Corrected scene' },
    },
  });
  for (const [path, bytes, privacy] of [[privatePath, hidden, 'sensitive'], [publicPath, published, 'public']]) {
    const f = fixture(reader);
    const input = correct(path, bytes);
    assert.deepEqual(await f.dispatch(input), { proposalId, status: 'pending' });
    const record = f.writes[0];
    if (!('correctionTarget' in record)) assert.fail('Expected a correction');
    assert.equal(record.scene, 'Corrected scene');
    assert.equal(record.quote, 'stored quote');
    assert.deepEqual(record.resolvedQuotes, []);
    assert.equal(record.takeaway, undefined);
    assert.equal(record.privacy, privacy);
    assert.deepEqual(record.correctionTarget, input.target);
    assert.deepEqual(record.tags, ['truth']);
  }
  const stale = fixture(reader);
  assert.deepEqual(await stale.dispatch(correct(publicPath, 'changed')), {
    statusCode: 409, error: 'Taste source changed or is unavailable', code: 'stale_revision',
  });
  assert.deepEqual(stale.calls, ['admit', 'lookup']);
  assert.equal(readFileSync(file, 'utf8'), hidden);
});
