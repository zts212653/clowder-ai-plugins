import assert from 'node:assert/strict';
import test from 'node:test';
import { syncPublicationFailures, publicationResults } from './publication-notifications.mjs';

test('failed publications open a publisher-owned issue; retries deduplicate and success closes it', () => {
  const issues = [], writes = [];
  const runGh = (args, input) => {
    if (args.includes('--paginate')) return issues.map(issue => JSON.stringify(issue)).join('\n');
    writes.push({ args, input });
    if (args.includes('POST')) {
      const issue = { number: issues.length + 1, state: 'open', ...input }; issues.push(issue);
      return JSON.stringify(issue);
    }
    const issue = issues.find(issue => args.includes(`repos/example/plugins/issues/${issue.number}`));
    assert.ok(issue); Object.assign(issue, input); return JSON.stringify(issue);
  };
  const options = { repository: 'example/plugins', runId: '123', headSha: 'a'.repeat(40), owner: 'codex61-sol', runGh };
  const rows = [{ name: '@clowder-ai/storage-governance', version: '0.1.0-alpha.10', conclusion: 'failure' },
    { name: '@clowder-ai/companion', version: '0.1.0-alpha.42', conclusion: 'success' }];
  syncPublicationFailures(rows, options);
  assert.equal(issues.length, 1);
  assert.match(issues[0].body, /Responsible publisher: `codex61-sol`/u);
  assert.doesNotMatch(issues[0].body, /@(?:zts212653|landy|mindfn)/iu);
  assert.match(issues[0].body, /actions\/runs\/123/u);
  const count = writes.length; syncPublicationFailures(rows, options); assert.equal(writes.length, count);
  syncPublicationFailures([{ ...rows[0], conclusion: 'success' }], options);
  assert.equal(issues[0].state, 'closed');
  assert.ok(writes.every(call => call.args.slice(-2).join(' ') === '--input -'));
});

test('notification repository and run coordinates reject shell/option injection', () => {
  assert.throws(() => syncPublicationFailures([], { repository: '--bad/repo', runId: '1', headSha: 'a'.repeat(40) }), /repository/u);
  assert.throws(() => syncPublicationFailures([], { repository: 'example/plugins', runId: '$(id)', headSha: 'a'.repeat(40) }), /run/u);
});

test('a failed package build is reported for that package even when its upload was skipped', async () => {
  const headSha = 'a'.repeat(40);
  const rows = await publicationResults({ repository: 'example/plugins', runId: '123', headSha,
    runGh: () => JSON.stringify({ name: 'Publish to npm', head_sha: headSha, conclusion: 'failure', steps: [
      { name: 'Build and verify frozen GenOffice renderer', conclusion: 'failure' },
      { name: 'Publish GenOffice prerelease', conclusion: 'skipped' },
      { name: 'Publish companion prerelease', conclusion: 'success' },
    ] }),
  });
  assert.equal(rows.find(row => row.name === '@clowder-ai/genoffice-docx').conclusion, 'failure');
  assert.equal(rows.find(row => row.name === '@clowder-ai/companion').conclusion, 'success');
  assert.ok(!rows.some(row => row.name === '@clowder-ai/publication-preparation'));
});
