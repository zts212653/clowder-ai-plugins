import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

const workflow = parse(await readFile(new URL('../.github/workflows/contract-ci.yml', import.meta.url), 'utf8'));

// Execute the checked-in conditions with GitHub's implicit success() rule.
// This models scheduling only; the production composite action has its own
// subprocess/registry tests, and the repaired workflow is also exercised on CI.
function publicationSchedule({ failedPackage, failedStep, prepared = true, cancelled = false, quickPhrasesPrerelease = true } = {}) {
  const outcomes = {};
  const attempted = [];
  let failed = false;
  for (const step of workflow.jobs.publish.steps) {
    const publication = step.uses === './.github/actions/publish-prerelease';
    if (!publication && step.id !== 'verify_memory_sdk' && !/^(?:Build |Verify Storage |Install dependencies)/u.test(step.name ?? '')) continue;
    const expression = (step.if ?? 'success()').replace(/^\$\{\{\s*|\s*\}\}$/gu, '');
    const explicitStatus = /\b(?:always|cancelled|failure|success)\s*\(/u.test(expression);
    const eligible = (explicitStatus || !failed) && runInNewContext(expression, {
      steps: outcomes, success: () => !failed && !cancelled, cancelled: () => cancelled,
      failure: () => failed, always: () => true,
    });
    const directory = step.with?.['package-directory'];
    if (eligible && publication) attempted.push(directory);
    const fail = (publication && directory === failedPackage) || step.name === failedStep || (!prepared && step.name === 'Install dependencies');
    const outcome = eligible ? (fail ? 'failure' : 'success') : 'skipped';
    if (step.id) outcomes[step.id] = {
      outcome,
      ...(step.id === 'build_quick_phrases' && { outputs: { prerelease: String(quickPhrasesPrerelease) } }),
    };
    if (outcome === 'failure' && !step['continue-on-error']) failed = true;
  }
  return { attempted, failed };
}

test('storage authentication failure does not skip companion or independent plugins and stays red', () => {
  const result = publicationSchedule({ failedPackage: 'packages/storage-governance' });
  assert.ok(result.attempted.includes('packages/companion'));
  assert.ok(result.attempted.includes('packages/github-operations'));
  assert.ok(result.attempted.includes('packages/quick-phrases'));
  assert.ok(result.attempted.includes('packages/memory-plugin'));
  assert.equal(result.failed, true, 'a failed package must still fail the job');
});

test('one plugin build failure only blocks publication of that plugin', () => {
  const result = publicationSchedule({ failedStep: 'Build and verify frozen GenOffice renderer' });
  assert.ok(result.attempted.includes('packages/companion'));
  assert.ok(result.attempted.includes('packages/github-operations'));
  assert.ok(!result.attempted.includes('packages/genoffice-docx'));
  assert.equal(result.failed, true);
});

test('SDK registry verification failure blocks Memory and keeps independent publications eligible', () => {
  const result = publicationSchedule({ failedStep: 'Verify the published SDK used by Memory' });
  assert.ok(!result.attempted.includes('packages/memory-plugin'));
  assert.ok(result.attempted.includes('packages/xiangqi'));
  assert.ok(result.attempted.includes('packages/github-operations'));
  assert.equal(result.failed, true);
});

test('deferring stable Quick Phrases leaves independent prereleases publishable', () => {
  const result = publicationSchedule({ quickPhrasesPrerelease: false });
  assert.ok(!result.attempted.includes('packages/quick-phrases'));
  assert.ok(result.attempted.includes('packages/companion'));
  assert.equal(result.failed, false);
});

test('publication never proceeds after preparation failure or cancellation', () => {
  assert.deepEqual(publicationSchedule({ prepared: false }).attempted, []);
  assert.deepEqual(publicationSchedule({ cancelled: true }).attempted, []);
});
