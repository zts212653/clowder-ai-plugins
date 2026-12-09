import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  cueDrillResultSchema,
  cueOutcomeResultSchema,
  cueToolDrillCoordinateSchema,
  type MemoryCueToolSourcePort,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
} from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import { EXPLICIT_APPROVED_TASTE_TRIGGERS } from '../src/cue/ExplicitApprovedTasteTriggerCatalog.js';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { CanonicalTasteMemoryCueSource } from '../src/cue/sources/TasteMemoryCueSource.js';
import { createCueTools } from '../src/operations/cue-tools.js';
import { FileTasteRepository } from '../src/taste/TasteRepository.js';

test('ordinary confirmed cues preserve scope and reopen Taste and project documents from plugin sources', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'turn' };
  const consumerCatId = 'clerk';
  const episode = new MemoryCueEpisodeStore(db);
  let receivedAt = 100;
  let proof = false;
  let sourceReads = 0;
  let evidenceChecks = 0;
  let widget = false;
  const project = mkdtempSync(join(tmpdir(), 'cue-published-taste-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '--initial-branch=main');
  const trigger = EXPLICIT_APPROVED_TASTE_TRIGGERS[0];
  const tasteFile = join(project, trigger.sourcePath);
  const featurePath = 'features/F123-cue.md';
  const featureFile = join(project, 'docs', featurePath);
  const featureContent = '# Confirmed feature\n\nCue body.\n';
  const vignette = '---\nwhen: 2026-11-11\nquotes: ["published"]\nscene: "test"\n' +
    'tags: ["ELI5","HTML富文本","可视化优先"]\nprivacy: public\ncatId: clerk\nproposalId: approved\n---\n';
  mkdirSync(dirname(tasteFile), { recursive: true });
  mkdirSync(dirname(featureFile), { recursive: true });
  writeFileSync(featureFile, featureContent);
  git('add', '--', 'docs/' + featurePath);
  const publish = (content: string) => {
    writeFileSync(tasteFile, content);
    git('add', '--', trigger.sourcePath);
    git('-c', 'user.name=Cue test', '-c', 'user.email=cue@example.test', 'commit', '-m', 'Update approved fixture');
    git('update-ref', 'refs/cat-cafe/taste/published', 'HEAD');
  };
  publish(vignette);
  const ordinary = cueToolDrillCoordinateSchema.parse({
    cueId: 'cue-evidence',
    opportunityId: 'provided-evidence',
    catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
    resolverFamily: 'project_knowledge',
    resolverVersion: 1,
    family: 'evidence',
    anchor: 'project-collection:contextual-source',
    revision: 'rev-1',
    scope,
    consumerCatId,
    expiresAt: 110,
  });
  const ownedSeed = cueToolDrillCoordinateSchema.parse({
    ...ordinary,
    cueId: 'cue-owned-seed',
    opportunityId: 'my-seed',
    resolverFamily: 'cat_owned_seed',
    family: 'owned_seed',
    anchor: 'owned-seed:clerk:one',
    expiresAt: 500,
  });
  const tasteSource = new CanonicalTasteMemoryCueSource(new FileTasteRepository(project), scope.ownerUserId);
  const approved = await tasteSource.resolveExplicit({ ownerUserId: scope.ownerUserId, triggerKey: 'ELI5' });
  assert.ok(approved);
  const tasteCue = cueToolDrillCoordinateSchema.parse({
    ...ordinary,
    cueId: 'cue-taste',
    opportunityId: 'provided-taste',
    resolverFamily: 'taste',
    family: 'taste',
    anchor: 'taste-vignette:' + trigger.sourcePath,
    revision: approved.revision,
    expiresAt: 500,
  });
  const featureRevision = 'sha256:' + createHash('sha256').update(featurePath).update('\0').update(featureContent).digest('hex');
  const featureCue = cueToolDrillCoordinateSchema.parse({
    ...ordinary,
    cueId: 'cue-feature',
    opportunityId: 'provided-feature',
    anchor: 'F123',
    revision: featureRevision,
    expiresAt: 500,
  });
  db.prepare(`INSERT INTO evidence_docs(anchor,kind,status,title,source_path,updated_at)
    VALUES ('F123','feature','done','Confirmed feature',?,'2026-12-07')`).run(featurePath);
  for (const item of [ordinary, ownedSeed, tasteCue, featureCue]) {
    episode.append({
      eventId: 'presented-' + item.cueId,
      idempotencyKey: 'presented-' + item.cueId,
      cueId: item.cueId,
      opportunityId: item.opportunityId,
      scope,
      consumerCatId,
      resolverFamily: item.resolverFamily,
      sourceAnchor: item.anchor,
      sourceRevision: item.revision,
      resolverVersion: item.resolverVersion,
      catalogVersion: item.catalogVersion,
      axis: 'consumption',
      consumptionOutcome: 'presented',
      occurredAt: 1,
    });
  }
  const native: MemoryCueToolSourcePort = {
    requestReceivedAt: () => receivedAt,
    issuePreparedHandle: () => assert.fail('ordinary cue operation cannot issue a preparation handle'),
    verifyCueHandle({ handle, kind }) {
      assert.equal(kind, 'presented');
      assert.ok(handle.startsWith('mch1.'));
      const label = handle.slice('mch1.'.length);
      if (label === 'wrong-thread') return { ok: false, reason: 'scope_mismatch' };
      if (label === 'unpresented') return { ok: false, reason: 'presentation_required' };
      const coordinates = { ordinary, taste: tasteCue, feature: featureCue, owned: ownedSeed };
      const coordinate = coordinates[label as keyof typeof coordinates];
      if (!coordinate) return { ok: false, reason: 'invalid_handle' };
      return receivedAt >= coordinate.expiresAt
        ? { ok: false, reason: 'expired', coordinate }
        : { ok: true, coordinate };
    },
    async readCueSource({ coordinate, window }) {
      assert.notEqual(coordinate.family, 'taste');
      assert.notEqual(coordinate.anchor, featureCue.anchor);
      sourceReads++;
      return coordinate.family === 'evidence'
        ? { status: 'ok', payload: { window } }
        : {
            status: 'ok',
            payload: {
              seedId: 'one',
              claim: 'synthetic private hypothesis',
              sourceKind: 'originated',
              sourceRunId: 'dream',
              sourceRevision: coordinate.revision,
              authority: 'producing_cat_private_hypothesis',
              allowedUse: 'present_loop_private_intent_or_silence',
            },
          };
    },
    async hasCueApplicationEvidence({ coordinate, evidence }) {
      evidenceChecks++;
      assert.equal(coordinate.cueId, ownedSeed.cueId);
      assert.deepEqual(evidence, { kind: 'owned_seed_intent', seedId: 'one' });
      return proof;
    },
  };
  const source = {
    async caller() {
      return {
        viewer: { type: 'cat' as const, catId: consumerCatId },
        userId: scope.ownerUserId,
        threadId: scope.threadId,
        invocationId: scope.invocationId,
      };
    },
    async assertCurrent() {},
    async hasAuthoredHtmlWidget() { return widget; },
  };
  const tools = await createCueTools({ db, runWrite: async (work) => work() }, {
    memorySource: source,
    memoryCueTools: native,
    memoryData: {
      dataDir: project, eventDbPath: ':memory:', tasteProjectRoot: project, tasteOwnerUserId: scope.ownerUserId,
      projectIndex: { docsRoot: join(project, 'docs'), publishedRoot: project, ownerUserId: scope.ownerUserId },
    },
  }, {
    discoverySource: () => assert.fail('ordinary cues do not run preparation discovery'),
    async readReceipt() { return assert.fail('ordinary Taste does not use Matter receipts'); },
  });
  assert.ok(tools);
  assert.deepEqual(await tools.dispatch({ operation: 'cue.prepare', input: { activity: 'html', query: 'task' } }), {
    status: 'not_available',
    delivery: 'unknown',
    pointers: [],
  });
  const drill = (handle: string) =>
    tools
      .dispatch({
        operation: 'cue.drill',
        input: { handle: 'mch1.' + handle, requestId: 'read', ...(['ordinary', 'feature'].includes(handle) ? { window: { offset: 4 } } : {}) },
      })
      .then(cueDrillResultSchema.parse);
  const apply = (handle: string) =>
    tools
      .dispatch({
        operation: 'cue.outcome',
        input: { handle: 'mch1.' + handle, requestId: 'done', outcome: 'applied' },
      })
      .then(cueOutcomeResultSchema.parse);
  assert.deepEqual(await drill('wrong-thread'), { status: 404, error: 'not_available' });
  assert.deepEqual(await drill('unpresented'), { status: 409, error: 'presentation_required' });
  assert.equal(sourceReads, 0);
  assert.deepEqual(await drill('ordinary'), {
    status: 'ok',
    payload: { window: { offset: 4 } },
    source: { family: 'evidence', revision: 'rev-1' },
  });
  receivedAt = 200;
  const late = await apply('ordinary');
  assert.equal(late.status, 'recorded');
  assert.ok('settlement' in late);
  assert.equal(late.settlement, 'late_after_drill');
  assert.equal(sourceReads, 2);
  assert.equal((await apply('ordinary')).status, 'recorded');
  assert.equal(sourceReads, 2, 'an exact ordinary retry reuses the immutable consumption witness');

  assert.deepEqual(await apply('owned'), { status: 409, error: 'application_evidence_required' });
  assert.equal(evidenceChecks, 0);
  assert.equal((await drill('owned')).status, 'ok');
  assert.deepEqual(await apply('owned'), { status: 409, error: 'application_evidence_required' });
  proof = true;
  assert.equal((await apply('owned')).status, 'recorded');
  assert.equal(evidenceChecks, 2);
  writeFileSync(featureFile, '# Dirty worktree');
  const feature = await drill('feature');
  assert.equal(feature.status, 'ok');
  assert.match(JSON.stringify(feature.payload), /Cue body/);
  assert.doesNotMatch(JSON.stringify(feature.payload), /Dirty worktree/);
  assert.equal((feature.payload as { contentRange: { start: number } }).contentRange.start, 4);
  db.prepare("UPDATE evidence_docs SET superseded_by='F124' WHERE anchor='F123'").run();
  assert.deepEqual(await drill('feature'), { status: 404, error: 'not_available' });
  const corrected = vignette.replace('published', 'corrected');
  writeFileSync(tasteFile, corrected);
  const taste = await drill('taste');
  assert.equal(taste.status, 'ok');
  assert.match(JSON.stringify(taste.payload), /published/);
  assert.deepEqual(await apply('taste'), { status: 409, error: 'application_evidence_required' });
  widget = true;
  assert.equal((await apply('taste')).status, 'recorded');
  publish(corrected);
  assert.deepEqual(await drill('taste'), { status: 404, error: 'not_available' });
  assert.equal(db.prepare("SELECT invalidation_reason FROM memory_cue_events WHERE cue_id='cue-taste' AND axis='invalidation'").pluck().get(), 'source_corrected');
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM memory_cue_events WHERE consumption_outcome='applied'").pluck().get(),
    3,
  );
});
