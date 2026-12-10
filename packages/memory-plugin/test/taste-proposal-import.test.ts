import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { TASTE_DECISION_FIELDS } from '@clowder-ai/plugin-memory-contract/proposals';
import type { PluginActionContext, PluginMessagingHost } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { openWorkerTasteProposals } from '../dist/operations/taste-owned-proposals.js';
import { memorySqliteBinding } from '../dist/sqlite-binding-path.js';

const owner = 'f221-history-owner';
const threadId = 'original-thread';
const catId = 'codex';
const sourceMessageId = 'original-origin';
const sourceRef = { messageId: sourceMessageId, threadId, kind: 'message' };
const payload = {
  scene: 'Original scene',
  quote: 'Original quote',
  tags: ['source'],
  dimension: 'visual-quality',
  privacy: 'public',
};

function encodeC2(id: string, status: string, clientRequestId?: string): Record<string, string> {
  const publication = {
    envelope: {
      approvalCardRef: { messageId: 'old-card-' + id, threadId },
      originRef: sourceRef,
      createdAt: 100,
      sourceFeatureId: 'F221',
      canonicalProposalId: id,
      ownerUserId: owner,
      requesterCatId: catId,
    },
    state: 'anchored',
  };
  return {
    id,
    userId: owner,
    threadId,
    catId,
    sourceMessageId,
    ...payload,
    tags: '[ "source" ]',
    status,
    createdAt: '100',
    approvalOriginRef: JSON.stringify(sourceRef),
    publication: JSON.stringify(publication),
    ...(clientRequestId ? { clientRequestId } : {}),
  };
}

const digest = (hash: Record<string, string>) =>
  createHash('sha256')
    .update(JSON.stringify(TASTE_DECISION_FIELDS.map((field) => [field, hash[field] ?? ''])))
    .digest('hex');

async function fixture(t: TestContext) {
  const base = join(import.meta.dirname, '..', '.tmp-verify', 'f221-history-fixtures');
  await mkdir(base, { recursive: true });
  const dataPath = await mkdtemp(join(base, 'proposal-'));
  const file = join(dataPath, 'taste-proposals.sqlite');
  const db = new Database(file, { nativeBinding: memorySqliteBinding() });
  db.exec(`CREATE TABLE taste_proposals (
    id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, client_request_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    capture_json TEXT NOT NULL, proposal_json TEXT NOT NULL, card_message_id TEXT, decided_at INTEGER, rejection_reason TEXT,
    UNIQUE(owner_user_id, client_request_id)
  );`);
  t.after(() => db.close());
  const nativeRecord = JSON.stringify({
    id: 'native-new',
    userId: owner,
    threadId,
    catId,
    sourceMessageId,
    ...payload,
    status: 'rejected',
    publicationState: 'anchored',
    createdAt: 108,
  });
  db.prepare('INSERT INTO taste_proposals VALUES (?,?,?,?,?,?,?,?,?)').run(
    'native-new',
    owner,
    'only-native',
    108,
    '',
    nativeRecord,
    'native-card',
    555,
    'own terminal',
  );
  const host: { dataPath: string; messaging: PluginMessagingHost } = {
    dataPath,
    messaging: {
      async get(id) {
        return id === sourceMessageId
          ? {
              id,
              threadId,
              userId: owner,
              catId: null,
              content: 'Private source',
              mentions: [],
              timestamp: 70,
              sourceRevision: 'revision',
              from: { kind: 'user', userId: owner },
            }
          : null;
      },
      async send() {
        throw new Error('the imported approval card was duplicated');
      },
      async subscribe() {},
      async unsubscribe() {},
    },
  };
  async function writeSnapshot(rows: Record<string, string>[], dedup: Record<string, string> = {}) {
    await writeFile(
      join(dataPath, 'legacy-taste-proposals.json'),
      JSON.stringify({
        v: 1,
        owners: [
          {
            ownerUserId: owner,
            proposals: Object.fromEntries(rows.map((row) => ['taste-proposal:' + row.id, row])),
            dedup,
          },
        ],
      }),
    );
  }
  return { db, host, nativeRecord, writeSnapshot };
}

test('C2 F221 rows, digest bytes, original cards and idempotency survive atomic private import and cold retry', async (t) => {
  const { db, host, nativeRecord, writeSnapshot } = await fixture(t);
  const pending = encodeC2('old-pending', 'pending', 'request-pending');
  const approving = encodeC2('old-approving', 'approving', 'request-approving');
  approving.approvedBy = owner;
  approving.decisionDigest = digest(approving);
  approving.vignetteSlug = 'old-checkpoint';
  approving.vignettePath = 'docs/taste/vignettes/old-checkpoint.md';
  const approved = encodeC2('old-settled', 'approved');
  approved.approvedBy = owner;
  approved.approvedAt = '1000';
  approved.vignetteSlug = 'old-approved';
  approved.vignettePath = 'docs/taste/vignettes/old-approved.md';
  delete approved.publication;
  approved.cardMessageId = 'legacy-original-card';
  const rejected = encodeC2('old-rejected', 'rejected', 'request-rejected');
  rejected.rejectedBy = owner;
  rejected.rejectedAt = '900';
  rejected.rejectionReason = 'Original rejection reason';
  const unanchored = encodeC2('old-unanchored', 'pending');
  unanchored.publication = JSON.stringify({
    state: 'legacy_unanchored',
    legacyThreadId: threadId,
    legacyMessageId: 'loose-old-card',
    classifiedAt: 200,
  });
  const supersededNative = encodeC2('native-new', 'pending', 'only-native');
  await writeSnapshot([pending, approving, approved, rejected, unanchored, supersededNative], {
    ['taste-proposal-dedup:' + owner + '::historic-dedup-key']: unanchored.id,
  });
  const write = async () => {
    throw new Error('the historically checkpointed file writer repeated');
  };
  let aggregate = await openWorkerTasteProposals(host, { write });
  t.after(() => aggregate.close());
  const actor: PluginActionContext = {
    userId: owner,
    catId,
    threadId,
    invocationId: 'test',
    originTriggerMessageId: sourceMessageId,
    async assertCurrent() {},
  };
  const browser = { ...actor, catId: 'user', browserAuthority: 'confirmed' as const };
  const read = (operation: 'get' | 'preview', proposalId: string) =>
    aggregate.dispatch(
      {
        operation: 'taste.proposal.' + operation,
        input: { proposalId },
      },
      browser,
    );
  assert.deepEqual(await read('get', pending.id), { proposalId: pending.id, status: 'pending' });
  const preview = (await read('preview', pending.id)) as { digest: string; fields: Record<string, string> };
  assert.equal(preview.digest, digest(pending));
  assert.equal(preview.fields.publication, pending.publication);
  assert.equal(preview.fields.approvalOriginRef, pending.approvalOriginRef);
  assert.deepEqual(
    await aggregate.dispatch(
      { operation: 'taste.propose', input: { ...payload, clientRequestId: pending.clientRequestId } },
      actor,
    ),
    { proposalId: pending.id, status: 'pending', deduped: true },
  );
  assert.deepEqual(
    await aggregate.dispatch(
      { operation: 'taste.propose', input: { ...payload, clientRequestId: 'historic-dedup-key' } },
      actor,
    ),
    { proposalId: unanchored.id, status: 'pending', deduped: true },
  );
  const history = await aggregate.readApprovalRecords({ kind: 'settled', featureId: 'F221' }, owner);
  assert.equal(history.records.length, 3);
  const first = history.records[0];
  assert.ok(first?.featureId === 'F221');
  assert.equal(first.proposal.status, 'approved');
  const row = history.records.find((item) => item.featureId === 'F221' && item.proposal.id === rejected.id);
  assert.ok(row?.featureId === 'F221');
  assert.equal(row.proposal.rejectionReason, rejected.rejectionReason);
  assert.deepEqual(
    db.prepare('SELECT proposal_json,rejection_reason FROM taste_proposals WHERE id=?').get('native-new'),
    {
      proposal_json: nativeRecord,
      rejection_reason: 'own terminal',
    },
  );
  assert.equal(
    db.prepare('SELECT card_message_id FROM taste_proposals WHERE id=?').pluck().get(approved.id),
    'legacy-original-card',
  );

  const approve = {
    operation: 'taste.proposal.decide',
    input: { proposalId: approving.id, action: 'approve', decidedAt: 1_250, decisionDigest: approving.decisionDigest },
  };
  assert.deepEqual(await aggregate.dispatch(approve, browser), {
    proposalId: approving.id,
    status: 'approved',
    vignettePath: approving.vignettePath,
    recovered: true,
    publicIndexProjection: true,
  });
  await aggregate.close();
  aggregate = await openWorkerTasteProposals(host, { write });
  assert.deepEqual(await read('get', approving.id), { proposalId: approving.id, status: 'approved' });
  assert.equal(db.prepare('SELECT decided_at FROM taste_proposals WHERE id=?').pluck().get(approving.id), 1_250);
  assert.equal(db.prepare('SELECT count(*) FROM taste_proposals').pluck().get(), 6);
});

test('a conflicting imported request rolls back all rows without replacing a private terminal record', async (t) => {
  const { db, host, nativeRecord, writeSnapshot } = await fixture(t);
  await writeSnapshot([
    encodeC2('fresh-offline-row', 'pending', 'incoming'),
    encodeC2('conflict', 'pending', 'only-native'),
  ]);
  await assert.rejects(openWorkerTasteProposals(host, {}), /legacy_taste_proposal_target_request_conflict/);
  assert.deepEqual(db.prepare('SELECT id,proposal_json FROM taste_proposals').all(), [
    { id: 'native-new', proposal_json: nativeRecord },
  ]);
  assert.equal(
    db.prepare("SELECT 1 FROM pragma_table_info('taste_proposals') WHERE name='history_json'").get(),
    undefined,
  );
});
