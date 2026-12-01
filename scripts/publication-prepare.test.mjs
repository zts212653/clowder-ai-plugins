import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { inspectPackageTrust, buildForPublication } from './publication-prepare.mjs';

const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'zts212653/clowder-ai-plugins',
  GITHUB_WORKFLOW_REF: 'zts212653/clowder-ai-plugins/.github/workflows/contract-ci.yml@refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://runner.example/id-token?x=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-secret' };

test('the exact-package real exchange response is reduced to a credential-free receipt', async () => {
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url: String(url), ...options });
    return calls.length === 1 ? Response.json({ value: 'identity-secret' }) : Response.json({ token: 'publish-secret' }, { status: 201 });
  };
  const receipt = await inspectPackageTrust('@clowder-ai/storage-governance', { env, fetchFn });
  assert.equal(receipt.accepted, true); assert.equal(receipt.published, false);
  assert.equal(calls[0].url, 'https://runner.example/id-token?x=1&audience=npm%3Aregistry.npmjs.org');
  assert.equal(calls[1].url, 'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@clowder-ai%2fstorage-governance');
  assert.equal(calls[1].method, 'POST'); assert.equal(calls[1].headers.authorization, 'Bearer identity-secret');
  assert.doesNotMatch(JSON.stringify(receipt), /runner-secret|identity-secret|publish-secret/u);
});

test('a rejected exchange remains rejected and a local shell cannot supply a trust receipt', async () => {
  let index = 0;
  const receipt = await inspectPackageTrust('@clowder-ai/companion', { env, fetchFn: async () =>
    ++index === 1 ? Response.json({ value: 'identity' }) : Response.json({ message: 'not trusted' }, { status: 404 }) });
  assert.equal(receipt.accepted, false); assert.equal(receipt.status, 404);
  await assert.rejects(inspectPackageTrust('@clowder-ai/companion', { env: { ...env, GITHUB_ACTIONS: undefined } }), /actual GitHub runner/u);
  await assert.rejects(inspectPackageTrust('@clowder-ai/companion', { env: { ...env, GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace('contract-ci', 'another') } }));
});

test('real pnpm process builds workspace prerequisites and selects the declared release archive build', async t => {
  const root = await mkdtemp(join(tmpdir(), 'publication-build-')), previousPath = process.env.PATH;
  const log = join(root, 'calls.jsonl');
  await writeFile(join(root, 'pnpm'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+'\\n');`, { mode: 0o755 });
  process.env.PATH = `${root}${delimiter}${previousPath}`;
  t.after(async () => { process.env.PATH = previousPath; await rm(root, { recursive: true, force: true }); });
  buildForPublication({ name: '@clowder-ai/memory-plugin', scripts: { build: 'ordinary', 'build:release': 'native registry archive' } });
  buildForPublication({ name: '@clowder-ai/storage-governance', scripts: { build: 'ordinary' } });
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls, [
    ['--filter', '@clowder-ai/memory-plugin^...', 'build'], ['--filter', '@clowder-ai/memory-plugin', 'run', 'build:release'],
    ['--filter', '@clowder-ai/storage-governance^...', 'build'], ['--filter', '@clowder-ai/storage-governance', 'run', 'build'],
  ]);
  await writeFile(join(root, 'pnpm'), `#!${process.execPath}\nconsole.error('dependency build failed');process.exit(1);`, { mode: 0o755 });
  assert.throws(() => buildForPublication({ name: '@clowder-ai/memory-plugin' }), /dependency build failed/u);
});
