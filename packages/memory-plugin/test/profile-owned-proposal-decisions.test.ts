import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { profileProposalsByTargetResultSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createOwnedProfileIndexRefresh } from '../dist/profile/owned-profile-index.js';
import { createOwnedProfileProposalDecisions } from '../src/operations/profile-owned-proposal-decisions.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import type { OwnedProfileProposal } from '../src/profile/profile-proposal-import.js';
import { openWorkerProfileProposalStore } from '../src/profile/profile-proposal-store.js';

const owner = 'owner';
const origin = { kind: 'message', threadId: 'private-thread', messageId: 'original-message' };
const approvalCardRef = { threadId: origin.threadId, messageId: 'approval-card' };
const approved = 'Durable canonical content';
const inputHash = createHash('sha256').update('').digest('hex');
type Raw = Record<string, string>;

function old(id: string, overrides: Raw = {}): Raw {
  return {
    proposalId: id,
    status: 'pending',
    sourceThreadId: origin.threadId,
    sourceInvocationId: 'old-turn',
    sourceCatId: 'clerk',
    targetLayer: 'primer',
    targetPath: 'relationship/persona-primer.md',
    beforeContent: '',
    baseContentHash: inputHash,
    afterContent: approved,
    rationale: 'Synthesized historical fixture',
    createdBy: owner,
    createdAt: '1000',
    signalProvenance: JSON.stringify({
      kind: 'cvo-instructed',
      sourceThreadId: origin.threadId,
      sourceMessageId: origin.messageId,
    }),
    cardMessageId: approvalCardRef.messageId,
    publication: JSON.stringify({
      state: 'anchored',
      envelope: {
        canonicalProposalId: id,
        sourceFeatureId: 'F231',
        ownerUserId: owner,
        requesterCatId: 'clerk',
        originRef: origin,
        approvalCardRef,
        createdAt: 1000,
      },
    }),
    ...overrides,
  };
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'profile-proposal-worker-'));
  const file = join(directory, 'legacy-profile-proposals.json');
  const database = join(directory, 'evidence.sqlite');
  const repository = new FileProfileRepository({ dataDir: directory });
  let db = new Database(database);
  let clock = 5000;
  const write = async <T>(job: () => T | Promise<T>) => job();
  const storeAt = () => openWorkerProfileProposalStore({ db, runWrite: write }, () => clock++);
  let store = storeAt();
  t.after(() => {
    db.close();
    rmSync(directory, { force: true, recursive: true });
  });
  const legacy = (records: Raw[]) =>
    writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        owners: [
          {
            ownerUserId: owner,
            proposals: Object.fromEntries(records.map((record) => ['profile-update:' + record.proposalId, record])),
            dedup: Object.fromEntries(
              records
                .filter((record) => record.clientRequestId)
                .map((record) => ['dedup:profile-update:' + owner + ':' + record.clientRequestId, record.proposalId]),
            ),
          },
        ],
      }),
      'utf8',
    );
  const actor = {
    catId: 'user',
    userId: owner,
    threadId: 'default',
    invocationId: 'browser',
    browserAuthority: 'session' as const,
    async assertCurrent() {},
  };
  const run = (relationshipKey = 'persona', refresh?: ReturnType<typeof createOwnedProfileIndexRefresh>) => {
    const member = { catId: 'clerk', displayName: 'Clerk', defaultModel: 'model', available: true, relationshipKey };
    return createOwnedProfileProposalDecisions(
      store,
      repository,
      { runWrite: write },
      {
        async get(id) {
          return id === member.catId ? member : null;
        },
        async list() {
          return [member];
        },
      },
      undefined,
      refresh,
    );
  };
  const command = (id: string, action?: 'approve' | 'reject') =>
    action
      ? { operation: 'profile.proposal.decide', input: { proposalId: id, action } }
      : { operation: 'profile.proposal.get', input: { proposalId: id } };
  return {
    directory,
    repository,
    legacy,
    run,
    command,
    actor,
    get store() {
      return store;
    },
    reopen() {
      db.close();
      db = new Database(database);
      store = storeAt();
    },
  };
}

test('cold historical anchored primer approval recovers partial checkpoints and keeps origin and requester receipts', async (t) => {
  const f = fixture(t);
  const id = 'historic-approve';
  const rootHint = join(f.directory, 'historical');
  f.legacy([
    old(id, {
      status: 'approving',
      approvedBy: owner,
      claimedAt: '1200',
      clientRequestId: 'request-1',
      writtenPath: rootHint + '/already-written.md',
      provenancePath: rootHint + '/already-written-record.md',
    }),
  ]);
  await f.store.importHistorical(f.directory);
  f.reopen();
  await f.store.importHistorical(f.directory);
  assert.deepEqual(await f.run()(f.command(id), f.actor), { proposalId: id, status: 'approving' });
  const outcome = await f.run()(f.command(id, 'approve'), f.actor);
  assert.ok('status' in outcome && outcome.status === 'approved' && 'recovered' in outcome && outcome.recovered);
  assert.equal(
    f.repository.readPrimer({ userId: owner, catId: 'clerk', relationshipKey: 'persona' })?.content,
    approved,
  );
  const stored = f.store.get(id);
  assert.ok(stored?.writtenPath && !stored.writtenPath.includes(rootHint));
  assert.ok(stored.provenancePath);
  assert.match(readFileSync(stored.provenancePath, 'utf8'), /signalSourceMessage: original-message/);
  const rows = await f.store.readApprovalRecords({ kind: 'settled_page', featureId: 'F231', limit: 1 }, owner);
  assert.equal(rows.records[0].featureId, 'F231');
  assert.ok(rows.frontier);
  assert.equal(rows.records[0].proposal.publication?.state, 'anchored');
  assert.equal(
    (await f.store.readApprovalRecords({ kind: 'settled', featureId: 'F231' }, 'foreign')).records.length,
    0,
  );
  assert.equal(f.store.listByTarget(owner, 'relationship/persona-primer.md').length, 1);
});

test('foreign, staged, stale-alias and rejected records fail with fixed old outcomes', async (t) => {
  const f = fixture(t);
  f.legacy([
    old('staged', { publication: JSON.stringify({ state: 'staged', stagedAt: 1000 }) }),
    old('legacy-alias', { targetPath: 'relationship/clerk-primer.md' }),
    old('rejection'),
  ]);
  await f.store.importHistorical(f.directory);
  const call = (id: string, action: 'approve' | 'reject', actor: PluginActionContext = f.actor) =>
    f.run()(f.command(id, action), actor);
  assert.deepEqual(await call('rejection', 'approve', { ...f.actor, userId: 'foreign' }), {
    statusCode: 403,
    error: 'Proposal does not belong to the current user',
  });
  const staged = await call('staged', 'approve');
  assert.ok('statusCode' in staged && staged.statusCode === 409);
  const alias = await call('legacy-alias', 'approve');
  assert.ok('error' in alias && alias.error?.includes('cannot be approved after persona migration'));
  assert.deepEqual(await call('rejection', 'reject'), { proposalId: 'rejection', status: 'rejected' });
  assert.deepEqual(await call('rejection', 'reject'), { proposalId: 'rejection', status: 'rejected', deduped: true });
  assert.equal(f.store.get('rejection')?.rejectedBy, owner);
});

test('historical import rejects mismatched signed navigation coordinates and leaves prior private records untouched', async (t) => {
  const f = fixture(t);
  f.legacy([old('stays')]);
  await f.store.importHistorical(f.directory);
  const wrong = old('foreign-proof');
  const parsed = JSON.parse(wrong.publication);
  parsed.envelope.ownerUserId = 'another-owner';
  wrong.publication = JSON.stringify(parsed);
  f.legacy([old('other'), wrong]);
  await assert.rejects(f.store.importHistorical(f.directory), /publication_identity_mismatch/);
  assert.ok(f.store.get('stays'));
  assert.equal(f.store.get('other'), null);
});

test('pre-revision Redis hashes survive cold re-open with exact missing audit fields', async (t) => {
  const f = fixture(t);
  f.legacy([
    old('pre-revision', { publication: '', baseContentHash: '', signalProvenance: '{not JSON' }),
    old('pre-provenance', { publication: '', signalProvenance: '{"kind":"obsolete","sourceMessageId":"m"}' }),
  ]);
  await f.store.importHistorical(f.directory);
  f.reopen();
  assert.deepEqual(f.store.get('pre-revision')?.signalProvenance, { kind: 'cat-declared', sourceThreadId: '' });
  assert.equal(f.store.get('pre-revision')?.baseContentHash, '');
  assert.deepEqual(f.store.get('pre-provenance')?.signalProvenance, {
    kind: 'cat-declared',
    sourceThreadId: '',
    sourceMessageId: 'm',
  });
  const decide = f.run();
  assert.deepEqual(await decide(f.command('pre-revision'), f.actor), {
    proposalId: 'pre-revision',
    status: 'pending',
  });
  assert.deepEqual(await decide(f.command('pre-revision', 'approve'), f.actor), {
    statusCode: 409,
    error: 'Primer changed since propose (optimistic lock); re-propose',
    status: 'stale',
  });
  assert.equal(f.store.get('pre-revision')?.status, 'pending');
  assert.equal(f.repository.readPrimer({ userId: owner, catId: 'clerk', relationshipKey: 'persona' }), null);
  assert.deepEqual(await decide(f.command('pre-revision', 'reject'), f.actor), {
    proposalId: 'pre-revision',
    status: 'rejected',
  });
  const approvedLegacy = await decide(f.command('pre-provenance', 'approve'), f.actor);
  assert.ok('status' in approvedLegacy && approvedLegacy.status === 'approved');
  const recorded = f.store.get('pre-provenance');
  assert.ok(recorded?.provenancePath);
  assert.match(readFileSync(recorded.provenancePath, 'utf8'), /- signalSourceThread: \n- signalSourceMessage: m/);
});

test('private capture reservation binds one request to one writer until atomic creation', async (t) => {
  const f = fixture(t);
  const first = await f.store.reserve(owner, 'capture-key', 'proposal-first');
  const concurrent = await f.store.reserve(owner, 'capture-key', 'proposal-second');
  assert.deepEqual(first, { proposalId: 'proposal-first', reserved: true });
  assert.deepEqual(concurrent, { proposalId: 'proposal-first', reserved: false });

  const proposal: OwnedProfileProposal = {
    proposalId: first.proposalId,
    status: 'pending',
    createdBy: owner,
    sourceThreadId: origin.threadId,
    sourceInvocationId: 'capture-turn',
    sourceCatId: 'clerk',
    targetLayer: 'primer',
    targetPath: 'relationship/persona-primer.md',
    beforeContent: '',
    baseContentHash: inputHash,
    afterContent: approved,
    rationale: 'Captured profile update',
    signalProvenance: { kind: 'cat-declared', sourceThreadId: origin.threadId, sourceMessageId: origin.messageId },
    createdAt: 2000,
    clientRequestId: 'capture-key',
    publication: { state: 'staged', stagedAt: 2000 },
  };
  assert.deepEqual(await f.store.createReserved({ ...proposal, proposalId: 'proposal-second' }, f.actor.assertCurrent), { status: 'reservation_changed' });
  assert.equal(await f.store.findByRequest(owner, 'capture-key'), null);
  assert.deepEqual(await f.store.createReserved(proposal, f.actor.assertCurrent), { status: 'created', proposal });
  assert.equal(f.store.findByRequest(owner, 'capture-key')?.proposalId, 'proposal-first');
  assert.deepEqual(await f.store.reserve(owner, 'capture-key', 'proposal-retry'), { proposalId: 'proposal-first', reserved: false });
});

test('profile proposal listing projects only the current owner and target while preserving legacy audit pins', async (t) => {
  const f = fixture(t);
  const first = old('legacy-proposal', { baseContentHash: '' });
  const second = old('other-target', {
    targetLayer: 'corpus',
    targetPath: 'corpus/shared-facts.md',
  });
  f.legacy([first, second]);
  await f.store.importHistorical(f.directory);
  const request = {
    operation: 'profile.proposals.by_target',
    input: { targetPath: 'relationship/persona-primer.md' },
  };
  const read = f.run();
  const rows = profileProposalsByTargetResultSchema.parse(await read(request, f.actor));
  assert.deepEqual(rows.map(({ proposalId, expectedRevision, approvalCardRef: card }) => ({ proposalId, expectedRevision, card })), [
    { proposalId: 'legacy-proposal', expectedRevision: 'sha256:', card: approvalCardRef },
  ]);
  assert.deepEqual(await read(request, { ...f.actor, userId: 'other-owner' }), []);
  const denied = await read(request, { ...f.actor, catId: 'clerk' });
  assert.ok('statusCode' in denied && denied.statusCode === 403);
});

test('Profile approval waits for the private library search index refresh', async (t) => {
  const f = fixture(t);
  const repository = f.repository;
  const runWrite = async <T>(job: () => T | Promise<T>) => job();
  const refresh = createOwnedProfileIndexRefresh({
    data: { dataDir: repository.dataDir, eventDbPath: ':memory:' },
    runWrite,
  }, owner);
  f.legacy([old('ready-to-index')]);
  await f.store.importHistorical(f.directory);
  const approved = await f.run('persona', refresh)(f.command('ready-to-index', 'approve'), f.actor);
  assert.ok('indexRefreshStatus' in approved && approved.indexRefreshStatus === 'refreshed');

  const index = new Database(join(f.directory, 'library', 'domain-user-profile', 'evidence.sqlite'), { readonly: true });
  try {
    const rows = index.prepare(`
      SELECT source_path FROM evidence_docs JOIN evidence_fts ON evidence_docs.rowid=evidence_fts.rowid
      WHERE evidence_fts MATCH 'canonical' ORDER BY source_path
    `).all();
    assert.ok(rows.some((entry) => (entry as { source_path: string }).source_path === 'relationship/persona-primer.md'));
  } finally {
    index.close();
  }
});
