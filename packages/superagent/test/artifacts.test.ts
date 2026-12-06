import assert from 'node:assert/strict';
import test from 'node:test';
import { artifactDetail, decideArtifact, flushArtifactReviews, registerArtifact, resumeArtifactReview } from '../src/artifacts.js';
import { assertGoalStages } from '../src/gates.js';
import { fixture } from './fixture.js';

const owner = async () => {};

test('source-bound review records one decision and original-conversation receipt under concurrent retries', async () => {
  const f = fixture();
  const item = await registerArtifact(f.host, { sourceRef: 'fixture:prototype', version: 'r1', title: '指挥台',
    format: 'html', reviewKind: 'prototype', preview: '<h1>内部评审</h1>', threadId: 'source-a' }, owner);
  const input = { id: item.artifact.id, version: 'r1', expectedRevision: item.revision, decision: 'approved' as const };
  const [a, b] = await Promise.all([decideArtifact(f.host, input, 'owner', owner), decideArtifact(f.host, input, 'owner', owner)]);
  assert.equal(a.artifact.reviewStatus, 'approved');
  assert.equal(b.artifact.receipt, a.artifact.receipt);
  assert.equal(f.sent.size, 1);
  assert.equal([...f.sent.values()][0]?.threadId, 'source-a');
  assert.equal([...f.sent.values()][0]?.wake, undefined);
  await assert.rejects(() => decideArtifact(f.host, { ...input, decision: 'changes_requested' }, 'owner', owner), /已经审阅/);
});

test('superseding versions and resuming deferred review preserve version history and gate current artifacts', async () => {
  const f = fixture();
  const input = { sourceRef: 'fixture:design', version: 'r1', title: '技术设计', format: 'markdown' as const,
    reviewKind: 'plan' as const, preview: '旧稿', themeId: 'theme-1', stageId: 'design', checkId: 'approve' };
  const first = await registerArtifact(f.host, input, owner);
  const next = await registerArtifact(f.host, { ...input, version: 'r2', preview: '修订后的方案', expectedRevision: first.revision }, owner);
  await assert.rejects(() => decideArtifact(f.host, { id: first.artifact.id, version: 'r1', expectedRevision: first.revision,
    decision: 'approved' }, 'owner', owner), /被替换/);
  assert.equal((await artifactDetail(f.host, { id: first.artifact.id, version: 'r1' })).preview, '旧稿');
  const goal = { objective: '交付设计', nextStep: '联调', currentStageId: 'integration', stages: [
    { id: 'design', title: '设计', status: 'completed' as const, checks: [{ id: 'approve', title: '审批' }] },
    { id: 'integration', title: '联调', status: 'in_progress' as const },
  ] };
  await assert.rejects(() => assertGoalStages(f.host, 'theme-1', goal), /未通过/);
  const locator = { id: next.artifact.id, version: 'r2' };
  const deferred = await decideArtifact(f.host, { ...locator, expectedRevision: next.revision, decision: 'deferred' }, 'owner', owner);
  const resumed = await resumeArtifactReview(f.host, { ...locator, expectedRevision: deferred.artifact.revision }, owner);
  assert.equal(resumed.artifact.reviewStatus, 'pending');
  await decideArtifact(f.host, { ...locator, expectedRevision: resumed.artifact.revision, decision: 'approved' }, 'owner', owner);
  await assertGoalStages(f.host, 'theme-1', goal);
});

test('an unavailable receipt does not reopen the owner decision, and only the receipt is retried', async () => {
  const f = fixture();
  const send = f.host.messaging.send;
  f.host.messaging.send = async () => { throw new Error('source temporarily unavailable'); };
  const item = await registerArtifact(f.host, { sourceRef: 'fixture:report', version: '1', title: '验收表',
    format: 'table', reviewKind: 'release', preview: [['项目', '结果'], ['工作', '完成']], threadId: 'source-a' }, owner);
  const locator = { id: item.artifact.id, version: '1' };
  const approved = await decideArtifact(f.host, { ...locator, expectedRevision: item.revision, decision: 'approved' }, 'owner', owner);
  assert.equal(approved.artifact.reviewStatus, 'approved');
  assert.equal(approved.artifact.receipt, undefined);
  f.host.messaging.send = send;
  await flushArtifactReviews(f.host);
  await flushArtifactReviews(f.host);
  assert.ok((await artifactDetail(f.host, locator)).artifact.receipt);
  assert.equal(f.sent.size, 1);
});
