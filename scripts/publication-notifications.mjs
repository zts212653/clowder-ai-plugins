import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

function gh(args, input) {
  const result = spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000,
    input: input === undefined ? undefined : JSON.stringify(input), maxBuffer: 16 * 1024 * 1024 });
  assert.equal(result.status, 0, `Publication notification failed: ${result.stderr}`);
  return result.stdout;
}

function coordinates({ repository, runId, headSha, owner = 'codex61-sol' }) {
  assert.match(repository ?? '', /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u, 'Use an exact repository');
  assert.match(runId ?? '', /^[1-9][0-9]*$/u, 'Use an exact run ID');
  assert.match(headSha ?? '', /^[a-f0-9]{40}$/u, 'Use the run head SHA');
  assert.match(owner, /^[a-z0-9][a-z0-9-]*$/u, 'Use a stable publisher handle');
}

/** Durable bot-only records; a configured repository Inbox supplies delivery. */
export function syncPublicationFailures(rows, { repository, runId, headSha, owner = 'codex61-sol', runGh = gh }) {
  coordinates({ repository, runId, headSha, owner });
  const output = runGh(['api', '--paginate', `repos/${repository}/issues?state=all&per_page=100`, '--jq',
    '.[] | select(.pull_request == null and .user.login == "github-actions[bot]" and ((.body // "") | startswith("<!-- npm-publication:v1:"))) | {number,body,state}']);
  const issues = output.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const actions = [];
  for (const row of rows) {
    assert.match(row.name, /^@clowder-ai\/[a-z0-9-]+$/u);
    assert.match(row.version, /^[a-zA-Z0-9.+-]+$/u);
    const key = `<!-- npm-publication:v1:${row.name}@${row.version}:${owner} -->`;
    const issue = issues.find(issue => issue.body.startsWith(key));
    if (row.conclusion === 'success') {
      if (issue?.state === 'open') {
        runGh(['api', '--method', 'PATCH', `repos/${repository}/issues/${issue.number}`, '--input', '-'], { state: 'closed' });
        actions.push({ action: 'resolved', number: issue.number });
      }
      continue;
    }
    if (row.conclusion !== 'failure') continue;
    const title = `npm publication follow-up: ${row.name}@${row.version}`;
    const body = [key, '', `Responsible publisher: \`${owner}\``,
      `Package: \`${row.name}@${row.version}\``, `Source commit: \`${headSha}\``,
      `Run: https://github.com/${repository}/actions/runs/${runId}`, '',
      'The run needs publisher follow-up. Independent package results remain visible in the same run.',
      'The publisher should inspect the exact registry identity and package-level Trusted Publisher before recovery.',
      'This record requests publisher follow-up, not account-owner login, token replacement or authentication.',
      'The configured repository Inbox routes new bot issues to its steward; the steward verifies the original run and routes to the responsible publisher.',
      'No package publication, catalog activation, tag change or permission change is authorized by this issue.',
    ].join('\n');
    if (!issue) {
      const created = JSON.parse(runGh(['api', '--method', 'POST', `repos/${repository}/issues`, '--input', '-'], { title, body }));
      actions.push({ action: 'created', number: created.number });
    } else if (issue.body !== body || issue.state !== 'open') {
      runGh(['api', '--method', 'PATCH', `repos/${repository}/issues/${issue.number}`, '--input', '-'], { title, body, state: 'open' });
      actions.push({ action: 'updated', number: issue.number });
    }
  }
  return actions;
}

export async function publicationResults({ repository, runId, headSha, runGh = gh, root = new URL('../', import.meta.url) }) {
  coordinates({ repository, runId, headSha });
  const raw = runGh(['api', '--paginate', `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`, '--jq', '.jobs[]']);
  const jobs = raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const workflow = parse(await readFile(new URL('.github/workflows/contract-ci.yml', root), 'utf8'));
  const job = jobs.find(job => job.name === 'Publish to npm');
  assert.ok(job, 'The exact publication job must be observable');
  assert.equal(job.head_sha, headSha, 'Publication results must belong to the checked-out run head');
  const rows = [];
  for (const step of workflow.jobs.publish.steps.filter(step => step.uses === './.github/actions/publish-prerelease')) {
    const manifest = JSON.parse(await readFile(new URL(`${step.with['package-directory']}/package.json`, root), 'utf8'));
    const actual = job.steps.find(actual => actual.name === step.name);
    const buildId = step.if?.match(/steps\.([a-zA-Z0-9_]+)\.outcome/u)?.[1];
    const build = workflow.jobs.publish.steps.find(step => step.id === buildId);
    const buildFailed = build && job.steps.some(actual => actual.name === build.name && actual.conclusion === 'failure');
    rows.push({ name: manifest.name, version: manifest.version,
      conclusion: buildFailed ? 'failure' : (actual?.conclusion ?? 'skipped') });
  }
  if (job.conclusion === 'failure' && !rows.some(row => row.conclusion === 'failure')) {
    rows.push({ name: '@clowder-ai/publication-preparation', version: headSha, conclusion: 'failure' });
  }
  return rows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = { repository: process.env.GITHUB_REPOSITORY, runId: process.env.GITHUB_RUN_ID,
    headSha: process.env.GITHUB_SHA, owner: process.env.PUBLICATION_OWNER ?? 'codex61-sol' };
  console.log(JSON.stringify(syncPublicationFailures(await publicationResults(options), options)));
}
