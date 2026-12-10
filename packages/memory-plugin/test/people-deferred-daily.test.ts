import { selectDeferredPersonProcessor } from '../src/operations/people-private-deferred-daily.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS,
  type DeferredPersonMemoryReceipt,
  type MemoryDeferredPersonDailyPort,
  deferredPersonMemoryReceiptSchema,
  getDeferredPersonDailySlot,
} from '@clowder-ai/plugin-memory-contract/people';
import { runDeferredPersonDaily } from '../src/operations/people-deferred-daily.js';

const ownerUserId = 'owner';
const now = Date.parse('2026-12-07T20:30:20Z');
const processor = { catId: 'curator', threadId: 'ops' };
const row = (suffix: string) =>
  deferredPersonMemoryReceiptSchema.parse({
    receiptId: 'deferred_person_' + suffix.repeat(32),
    ownerUserId,
    requesterCatId: 'assistant',
    invocationId: 'origin-invocation-' + suffix,
    originMessageRef: { kind: 'message', threadId: 'origin', messageId: 'msg-' + suffix },
    subject: 'Known person ' + suffix,
    normalizedSubject: 'known person ' + suffix,
    registryBinding: { kind: 'registered_person', ref: 'person_' + suffix },
    sourceCoordinates: [
      {
        kind: 'message',
        sourceRef: { kind: 'message', threadId: 'origin', messageId: 'msg-' + suffix },
        resolvedDigest: 'a'.repeat(64),
      },
    ],
    dedupeHash: suffix.repeat(64),
    sourceBundleDigest: 'f'.repeat(64),
    createdAt: 100,
    updatedAt: 100,
    retention: 'owner_controlled_no_ttl',
    state: 'deferred',
  });
const first = row('a');
const second = row('b');
const old = row('c');

function fixture() {
  let time = now;
  let scheduledAt: number | undefined;
  let accepted = true;
  let eligible = true;
  let bind = true;
  const events: string[] = [];
  const receipts = new Map<string, DeferredPersonMemoryReceipt>([
    [first.receiptId, first],
    [second.receiptId, second],
    [
      old.receiptId,
      {
        ...old,
        state: 'claimed',
        claimId: 'previous',
        claimUntil: now - 1,
        processorCatId: 'old',
        processingThreadId: 'old-room',
      },
    ],
  ]);
  const port: MemoryDeferredPersonDailyPort = {
    async scheduleScope() {
      return { ownerUserId, now: time, timeZone: 'Asia/Shanghai', scheduledAt };
    },
    async openDailyOccurrence({ localDay }) {
      assert.equal(localDay, '2026-12-08');
      events.push('day');
      if (!accepted) return false;
      accepted = false;
      return true;
    },
    async listReady({ limit }) {
      assert.equal(limit, 8);
      events.push('list');
      return [...receipts.values()];
    },
    async expireClaim({ receiptId, claimId }) {
      assert.equal(receiptId, old.receiptId);
      assert.equal(claimId, 'previous');
      events.push('expire');
    },
    async admitProcessor() {
      events.push('admit_processor');
      return eligible ? processor : null;
    },
    async readReceipt({ receiptId }) {
      return receipts.get(receiptId) ?? null;
    },
    async claimReceipt({ receiptId, claimId, leaseMs }) {
      assert.equal(leaseMs, DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS);
      const found = receipts.get(receiptId);
      if (!found) assert.fail();
      events.push('claim:' + claimId);
      return {
        ...found,
        state: 'claimed',
        claimId,
        claimUntil: now + leaseMs,
        processorCatId: processor.catId,
        processingThreadId: processor.threadId,
      };
    },
    async prepareReentry() {
      return assert.fail('no lineage on the test sources');
    },
    async releaseClaim({ claimId }) {
      events.push('release:' + claimId);
    },
    async deliver(input) {
      events.push('deliver');
      assert.deepEqual(input.claims, [
        { receiptId: first.receiptId, claimId: '1' },
        { receiptId: second.receiptId, claimId: '2' },
      ]);
      assert.match(input.content, /2 independent receipt packet/);
      assert.match(input.content, /origin#msg-a/);
      assert.match(input.content, /origin#msg-b/);
      assert.ok(!input.content.includes('origin#msg-c'));
      return { messageId: 'scheduled-envelope' };
    },
    async bindProcessingMessage({ messageId, claimId }) {
      assert.equal(messageId, 'scheduled-envelope');
      events.push('bind:' + claimId);
      return bind;
    },
  };
  let next = 0;
  return {
    events,
    setScheduledAt: (time: number) => {
      scheduledAt = time;
    },
    port,
    receipts,
    setTime: (t: number) => {
      time = t;
    },
    denyActor: () => {
      eligible = false;
    },
    denyBind: () => {
      bind = false;
    },
    run: (signal?: AbortSignal) => runDeferredPersonDaily(port, {}, signal, () => String(++next)),
  };
}

test('deferred delivery preserves prior member roles, non-lead preference and quota exclusions', () => {
  const member = (catId: string, role: string, lead = false, scarce = false) => ({
    catId,
    roles: [role],
    lead,
    scarce,
  });
  const lead = member('lead', 'memory-spike', true);
  const scarce = member('scarce', 'memory-spike', false, true);
  const unrelated = member('unrelated', 'designer');
  assert.equal(selectDeferredPersonProcessor([lead, scarce, unrelated, member('architect', 'architect')]), 'architect');
  assert.equal(selectDeferredPersonProcessor([lead, member('b', 'assistant'), member('a', 'assistant')]), 'a');
  assert.equal(selectDeferredPersonProcessor([lead, scarce]), 'lead');
  assert.equal(selectDeferredPersonProcessor([scarce, unrelated]), null);
});

test('deferred clerk opens exactly one household 04:30 occurrence and delivers one bounded exact batch', async () => {
  assert.equal(getDeferredPersonDailySlot(now, 'Asia/Shanghai'), '2026-12-08');
  assert.equal(getDeferredPersonDailySlot(now, 'UTC'), null);
  const f = fixture();
  f.setTime(now - 60_000);
  assert.deepEqual(await f.run(), { processed: 0 });
  assert.deepEqual(f.events, []);
  f.setTime(now);
  assert.deepEqual(await f.run(), { processed: 2 });
  assert.deepEqual(f.events, [
    'day',
    'list',
    'expire',
    'admit_processor',
    'claim:1',
    'claim:2',
    'deliver',
    'bind:1',
    'bind:2',
  ]);
  assert.deepEqual(await f.run(), { processed: 0 });
  assert.equal(f.events.at(-1), 'day');
});

test('deferred clerk denies unadmitted route before any claim, and releases each current claim on failed binding', async () => {
  const denied = fixture();
  denied.denyActor();
  assert.deepEqual(await denied.run(), { processed: 0 });
  assert.deepEqual(denied.events, ['day', 'list', 'expire', 'admit_processor']);
  const failed = fixture();
  failed.denyBind();
  await assert.rejects(failed.run(), /could not bind its processing message/);
  assert.deepEqual(failed.events.slice(-4), ['deliver', 'bind:1', 'release:1', 'release:2']);
});

test('deferred clerk keeps native approved reentry, releases retry-later and omits terminal packets', async () => {
  const f = fixture();
  const terminal = row('d');
  f.receipts.set(terminal.receiptId, terminal);
  for (const receipt of [first, second, terminal]) {
    const lineage = {
      reflexId: 'asr-person-memory',
      reflexVersion: 1,
      generation: 1,
      opportunityId: 'write_opp_' + 'a'.repeat(32),
      dedupeLineage: 'write_lineage_' + 'b'.repeat(32),
    };
    f.receipts.set(
      receipt.receiptId,
      deferredPersonMemoryReceiptSchema.parse({
        ...receipt,
        writeOpportunityLineage: lineage,
        writeOpportunityReceipt: {
          ...lineage,
          v: 1,
          receiptId: receipt.receiptId,
          sourceRefs: [
            {
              artifactId: 'transcript',
              sourceRevision: 'sha256:' + 'a'.repeat(64),
              attributionRevision: 'sha256:' + 'b'.repeat(64),
              segmentStart: 0,
              segmentEnd: 10,
            },
          ],
          eligibleAt: now - 30,
          expiresAt: now + 60_000,
          rearmPredicate: 'next_eligible_owner_context_after_defer',
          destinationProposalContract: 'F276.CaptureCandidate.v1',
          state: 'deferred',
        },
      }),
    );
  }
  f.port.prepareReentry = async ({ receiptId }) =>
    receiptId === first.receiptId ? 'prepared' : receiptId === second.receiptId ? 'retry_later' : 'terminal';
  f.port.deliver = async ({ claims, content }) => {
    assert.deepEqual(claims, [{ receiptId: first.receiptId, claimId: '1' }]);
    assert.match(content, /write-opportunity lineage: reflex=asr-person-memory v1/);
    assert.match(content, /reentryReceipt=/);
    assert.ok(!content.includes('origin#msg-b'));
    assert.ok(!content.includes('origin#msg-d'));
    return { messageId: 'scheduled-envelope' };
  };
  assert.deepEqual(await f.run(), { processed: 1 });
  assert.ok(f.events.includes('release:2'));
  assert.ok(!f.events.includes('release:3'));
});

test('a queued approved daily occurrence uses its scheduled calendar slot and actual lease expiry clock', async () => {
  const f = fixture();
  f.setScheduledAt(now - 20_000);
  f.setTime(now + 90_000);
  assert.equal(getDeferredPersonDailySlot(now + 90_000, 'Asia/Shanghai'), null);
  assert.deepEqual(await f.run(), { processed: 2 });
  assert.ok(f.events.includes('expire'));
});
