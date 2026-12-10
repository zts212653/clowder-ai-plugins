import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  type EntityProposalRecord,
  entityProposalDecisionResultSchema,
  type MemoryEntityProposalPort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import Database from 'better-sqlite3';
import { recoverEntityMentionProjections } from '../dist/entity/publish-entity-mentions.js';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import { createEntityProposalDispatch } from '../dist/operations/entity-proposal-decisions.js';

test('F260 file-backed staging rolls back derived failure and changed corpus before publishing exactly once', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'f260-mentions-'));
  const databasePath = join(root, 'evidence.sqlite');
  const db = new Database(databasePath, { nativeBinding: memorySqliteBinding() });
  t.after(() => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(databasePath + suffix, { force: true });
    rmdirSync(root);
  });
  db.pragma('journal_mode = WAL');
  db.exec(EVIDENCE_SCHEMA_V84);
  db.exec(
    'INSERT INTO memory_source_revision (id, revision) VALUES (1, 0);' +
      "INSERT INTO evidence_docs (anchor,kind,status,title,updated_at) VALUES ('thread-fixture','thread','active','Fixture','2026-11-28');" +
      "INSERT INTO evidence_passages (doc_anchor,passage_id,content,created_at) VALUES ('thread-fixture','prior','The earlier scope fixture was present.','2026-11-28');",
  );

  const owner = 'owner';
  const proposalId = 'fixture-approval';
  const entityId = 'concept:scope-fixture';
  let proposal: EntityProposalRecord = {
    proposalId,
    status: 'pending',
    entityId,
    entityType: 'concept',
    canonicalName: 'scope fixture',
    aliases: [],
    stance: 'endorsed',
    visibilityScope: 'workspace',
    provenance: [],
    rationale: 'Fixture approval',
    ownerUserId: owner,
    sourceThreadId: 'thread',
    publicationState: 'anchored',
  };
  let announcements = 0;
  const native: MemoryEntityProposalPort = {
    async readEntityProposal() {
      return { status: 'owned', proposal };
    },
    async changeEntityProposal(step) {
      if (step.action === 'claim') {
        proposal = {
          ...proposal,
          status: 'approved',
          approvalAttempt: { decidedAt: step.decidedAt, fingerprint: step.decisionFingerprint },
        };
      } else if (step.action === 'rollback') {
        proposal = { ...proposal, status: 'pending', approvalAttempt: undefined };
      } else if (step.action === 'announce') {
        announcements++;
        assert.equal(
          db
            .prepare('SELECT count(*) FROM entity_mentions WHERE entity_id=? AND passage_id=?')
            .pluck()
            .get(entityId, 'prior'),
          1,
        );
      } else {
        assert.fail(`unexpected proposal change ${step.action}`);
      }
      return proposal;
    },
  };
  const dispatch = createEntityProposalDispatch(
    {
      db,
      async runWrite(work) {
        return work();
      },
    },
    {
      async caller() {
        return { userId: owner, viewer: { type: 'user' }, invocationId: 'fixture', threadId: 'thread' };
      },
      async assertCurrent() {},
    },
    native,
  );
  const decide = () =>
    dispatch({
      operation: 'entity.proposal.decide',
      input: {
        action: 'approve',
        proposalId,
        decidedAt: 301,
      },
    }).then(entityProposalDecisionResultSchema.parse);
  const revisions = () =>
    db.prepare('SELECT count(*) FROM entity_revision_events WHERE proposal_id=?').pluck().get(proposalId);
  const staged = () => db.prepare('SELECT count(*) FROM entity_mention_rows WHERE entity_id=?').pluck().get(entityId);

  db.exec(
    "CREATE TRIGGER f260_test_block_stage BEFORE INSERT ON entity_mention_rows BEGIN SELECT RAISE(ABORT, 'fixture stage failure'); END",
  );
  assert.equal((await decide()).status, 500);
  assert.equal(proposal.status, 'pending');
  assert.equal(revisions(), 0);
  assert.equal(staged(), 0);
  db.exec('DROP TRIGGER f260_test_block_stage');

  const events = channel('cat-cafe.entity-mention-projection');
  let drift = false;
  const changeCorpus = () => {
    if (drift) return;
    drift = true;
    db.prepare(
      "UPDATE evidence_passages SET content='The later scope fixture is current.' WHERE passage_id='prior'",
    ).run();
  };
  events.subscribe(changeCorpus);
  try {
    assert.equal((await decide()).status, 500);
  } finally {
    events.unsubscribe(changeCorpus);
  }
  assert.equal(drift, true);
  assert.equal(proposal.status, 'pending');
  assert.equal(revisions(), 0);
  assert.equal(staged(), 0);
  assert.equal(announcements, 0);

  assert.deepEqual(await decide(), { proposalId, status: 'approved', entityId });
  assert.equal(announcements, 1);
  assert.equal(revisions(), 1);
  assert.equal(staged(), 1);

  const generation = db
    .prepare("INSERT INTO entity_mention_generations (owner_pid, phase, scopes_json) VALUES (0, 'staging', '{}')")
    .run().lastInsertRowid;
  db.prepare(
    'INSERT INTO entity_mention_rows(generation,entity_id,doc_anchor,passage_id,surface,surface_norm,source,provenance_json,created_at)' +
      " VALUES (?,?,'thread-fixture','prior','abandoned','abandoned','passage','[]','2026-11-28')",
  ).run(generation, entityId);
  assert.equal(staged(), 2);
  await recoverEntityMentionProjections(db);
  assert.equal(staged(), 1);
  assert.equal(revisions(), 1);
  assert.equal(db.prepare('SELECT count(*) FROM entity_mention_generations').pluck().get(), 0);
});
