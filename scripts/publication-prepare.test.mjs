import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPackageTrust } from './publication-prepare.mjs';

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
