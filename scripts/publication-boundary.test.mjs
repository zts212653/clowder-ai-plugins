import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { syncPublicationFailures, publicationResults } from './publication-notifications.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'publication-boundary-'));
  await mkdir(join(root, 'bin')); const previousPath = process.env.PATH;
  process.env.PATH = `${join(root, 'bin')}${delimiter}${previousPath}`;
  t.after(async () => { process.env.PATH = previousPath; await rm(root, { recursive: true, force: true }); });
  const executable = (name, body) => writeFile(join(root, 'bin', name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return { root, executable };
}

test('default gh process sends JSON stdin through create, update, close and reads exact-head job results', async t => {
  const { root, executable } = await fixture(t);
  const state = join(root, 'issues.json'), log = join(root, 'calls.jsonl');
  await writeFile(state, '[]');
  const headSha = 'a'.repeat(40);
  await executable('gh', `
const fs = require('node:fs'), args = process.argv.slice(2), input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({args,input})+'\\n');
if (args.some(arg=>arg.includes('/jobs?'))) {
  console.log(JSON.stringify({name:'Publish to npm',head_sha:${JSON.stringify(headSha)},conclusion:'failure',steps:[
    {name:'Publish Storage Governance prerelease',conclusion:'failure'},
    {name:'Publish companion prerelease',conclusion:'success'}]})); process.exit(0);
}
const path=${JSON.stringify(state)}, rows=JSON.parse(fs.readFileSync(path));
if (args.includes('--paginate')) { console.log(rows.map(row=>JSON.stringify(row)).join('\\n')); process.exit(0); }
if (!args.includes('--input') || args.at(-1)!=='-') process.exit(3);
const payload=JSON.parse(input); let row;
if (args.includes('POST')) { row={number:rows.length+1,state:'open',...payload}; rows.push(row); }
else { row=rows.find(row=>args.includes('repos/example/plugins/issues/'+row.number)); if(!row)process.exit(4);Object.assign(row,payload); }
fs.writeFileSync(path,JSON.stringify(rows)); console.log(JSON.stringify(row));
`);
  const options = { repository: 'example/plugins', runId: '123', headSha };
  const row = { name: '@clowder-ai/storage-governance', version: '0.1.0-alpha.10', conclusion: 'failure' };
  assert.equal(syncPublicationFailures([row], options)[0].action, 'created');
  assert.deepEqual(syncPublicationFailures([row], options), []);
  syncPublicationFailures([row], { ...options, runId: '124' });
  syncPublicationFailures([{ ...row, conclusion: 'success' }], options);
  const stored = JSON.parse(await readFile(state, 'utf8'));
  assert.equal(stored.length, 1); assert.equal(stored[0].state, 'closed');
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.filter(call => call.args.includes('--method')).map(call => call.args[2]), ['POST', 'PATCH', 'PATCH']);
  assert.ok(calls.every(call => !call.args.some(arg => arg.includes('/comments'))));
  const results = await publicationResults(options);
  assert.equal(results.find(row => row.name === '@clowder-ai/storage-governance').conclusion, 'failure');
  assert.equal(results.find(row => row.name === '@clowder-ai/companion').conclusion, 'success');
  await assert.rejects(publicationResults({ ...options, headSha: 'b'.repeat(40) }), /checked-out run head/u);
});

test('default npm subprocess checks the actual exact runtime dependency and stops before packing', async t => {
  const { root, executable } = await fixture(t); const calls = join(root, 'npm-calls.jsonl');
  await mkdir(join(root, 'packages/example'), { recursive: true });
  await writeFile(join(root, 'packages/example/package.json'), JSON.stringify({
    name: '@clowder-ai/example', dependencies: { '@clowder-ai/plugin-contract': '0.4.0-candidate.0' },
  }));
  const command = new URL('./publication-dependencies.mjs', import.meta.url).pathname;
  await executable('npm', `require('node:fs').appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');console.log('"0.4.0-candidate.0"');`);
  let result = spawnSync(process.execPath, [command, 'packages/example'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse((await readFile(calls, 'utf8')).trim()), ['view', '@clowder-ai/plugin-contract@0.4.0-candidate.0', 'version', '--json']);
  await executable('npm', 'console.error("E404 exact dependency missing");process.exit(1);');
  result = spawnSync(process.execPath, [command, 'packages/example'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Cannot verify dependency.*E404/us);
});

test('real pnpm passes the workflow argv to the readiness CLI and blocks an unprepared new publisher', async t => {
  const { root, executable } = await fixture(t);
  await mkdir(join(root, '.github/workflows'), { recursive: true }); await mkdir(join(root, 'catalog'));
  for (const name of ['existing', 'new']) {
    await mkdir(join(root, `packages/${name}`), { recursive: true });
    await writeFile(join(root, `packages/${name}/package.json`), JSON.stringify({ name: `@clowder-ai/${name}`, version: '0.1.0-alpha.1' }));
  }
  const workflow = names => `jobs:\n  publish:\n    steps:\n${names.map(name => `      - uses: ./.github/actions/publish-prerelease\n        with:\n          package-directory: packages/${name}\n`).join('')}`;
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  await writeFile(join(root, '.github/workflows/contract-ci.yml'), workflow(['existing']));
  git('init', '-b', 'main'); git('config', 'user.name', 'Publication fixture');
  git('config', 'user.email', 'fixture@example.invalid'); git('config', 'commit.gpgsign', 'false');
  git('add', '.'); git('commit', '-m', 'Baseline'); const base = git('rev-parse', 'HEAD');
  await writeFile(join(root, '.github/workflows/contract-ci.yml'), workflow(['existing', 'new']));
  await writeFile(join(root, 'package.json'), JSON.stringify({ private: true,
    scripts: { 'publication:check': `node ${new URL('./publication-readiness.mjs', import.meta.url).pathname}` } }));
  const registryFixture = join(root, 'registry-fixture.mjs');
  await writeFile(registryFixture, `import assert from 'node:assert/strict';
globalThis.fetch = async url => {
  assert.equal(String(url),'https://registry.npmjs.org/%40clowder-ai%2Fnew');
  return new Response(JSON.stringify({name:'@clowder-ai/new',versions:{'0.1.0-alpha.1':{
    name:'@clowder-ai/new',version:'0.1.0-alpha.1',dist:{integrity:'sha512-exact'}
  }}}));
};`);
  const check = () => spawnSync('pnpm', ['publication:check', '--', '--base-sha', base], {
    cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--import=${registryFixture}` },
  });
  let result = check(); assert.notEqual(result.status, 0); assert.match(result.stderr, /declare first publication and package-level trust/u);
  await writeFile(join(root, 'catalog/publication-readiness.json'), JSON.stringify({ schemaVersion: 1, packages: [{
    directory: 'packages/new', packageName: '@clowder-ai/new', owner: 'codex61-sol',
    firstPublication: { version: '0.1.0-alpha.1', integrity: 'sha512-exact', evidenceRef: 'https://github.com/zts212653/clowder-ai-plugins/actions/runs/123' },
    trustedPublisher: { repository: 'zts212653/clowder-ai-plugins', workflow: 'contract-ci.yml', environment: null,
      permissions: ['createPackage'], evidenceRef: 'https://github.com/zts212653/clowder-ai-plugins/actions/runs/123' },
  }] }));
  result = check(); assert.equal(result.status, 0, result.stdout + result.stderr);
});
