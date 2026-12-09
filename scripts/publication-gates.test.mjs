import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

const root = new URL('../', import.meta.url);
const workflow = parse(await readFile(new URL('.github/workflows/contract-ci.yml', root), 'utf8'));
const steps = workflow.jobs.publish.steps;
const survivesEarlierFailure = /^\$\{\{ !cancelled\(\) && /u;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

// publication-isolation.test.mjs models scheduling for the packages that exist today. This pins the rule itself,
// so a package added later cannot quietly return to "any earlier failure skips me".
test('every publication step is gated by its own package build and still runs after another package fails', async () => {
  const byId = new Map(steps.filter(step => step.id).map(step => [step.id, step]));
  const publications = steps.filter(step => step.uses === './.github/actions/publish-prerelease');
  assert.ok(publications.length > 0);
  const gated = new Set();
  for (const publication of publications) {
    const directory = publication.with['package-directory'];
    const { name } = JSON.parse(await readFile(new URL(`${directory}/package.json`, root), 'utf8'));
    const gates = [...(publication.if ?? '').matchAll(/steps\.([A-Za-z0-9_]+)\.outcome == 'success'/gu)].map(match => match[1]);
    assert.match(publication.if ?? '', survivesEarlierFailure, `${directory}: a publication must still run when another package failed`);
    const checks = directory === 'packages/memory-plugin' ? ['verify_memory_sdk'] : [];
    assert.deepEqual(gates.slice(1), checks, `${directory}: gate only on its own build and required checks`);
    const build = byId.get(gates[0]);
    assert.ok(build && steps.indexOf(build) < steps.indexOf(publication), `${directory}: gate step ${gates[0]} must exist before the publication`);
    assert.match(build.run ?? '', new RegExp(`${escape(name)}(?![a-z0-9-])`, 'u'), `${directory}: gate step ${gates[0]} must build ${name}`);
    assert.match(build.if ?? '', survivesEarlierFailure, `${gates[0]}: a build must still run when another package failed`);
    assert.ok(!gated.has(gates[0]), `${gates[0]}: one build step must not gate two publications`);
    gated.add(gates[0]);
    for (const checkId of checks) {
      const check = byId.get(checkId);
      assert.ok(check && steps.indexOf(build) < steps.indexOf(check) && steps.indexOf(check) < steps.indexOf(publication),
        `${directory}: ${checkId} must run between its own build and publication`);
    }
  }
});
