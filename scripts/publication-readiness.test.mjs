import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPublicationReadiness } from './publication-readiness.mjs';

const directory = 'packages/example';
const manifest = { name: '@clowder-ai/example', version: '0.1.0-alpha.1' };
const record = { directory, packageName: manifest.name, owner: 'codex61-sol',
  firstPublication: { version: manifest.version, integrity: 'sha512-exact',
    evidenceRef: 'https://github.com/zts212653/clowder-ai-plugins/actions/runs/123' },
  trustedPublisher: { repository: 'zts212653/clowder-ai-plugins', workflow: 'contract-ci.yml', environment: null,
    permissions: ['createPackage'], evidenceRef: 'https://github.com/zts212653/clowder-ai-plugins/actions/runs/124' },
};
const options = { currentDirectories: [directory], baseDirectories: [], records: [],
  readManifest: async () => manifest, registryIntegrity: async () => 'sha512-exact' };

test('a newly added publisher cannot reach main without first-publication and package-trust evidence', async () => {
  await assert.rejects(assertPublicationReadiness(options), /first publication and package-level trust/u);
  const missingTrust = structuredClone(record); delete missingTrust.trustedPublisher;
  await assert.rejects(assertPublicationReadiness({ ...options, records: [missingTrust] }), /package-level trust/u);
});

test('the exact published bootstrap identity and reviewed workflow trust admit a new package', async () => {
  assert.deepEqual(await assertPublicationReadiness({ ...options, records: [record] }), [directory]);
  await assert.rejects(assertPublicationReadiness({ ...options, records: [record], registryIntegrity: async () => undefined }), /first publication is not verified/u);
  await assert.rejects(assertPublicationReadiness({ ...options, records: [record], registryIntegrity: async () => 'sha512-other' }), /first publication is not verified/u);
});

test('another workflow, environment or package cannot stand in for the required trust', async () => {
  for (const patch of [{ workflow: 'another.yml' }, { environment: 'production' },
    { repository: 'someone/else' }, { permissions: ['manageDistTags'] }]) {
    const changed = structuredClone(record); Object.assign(changed.trustedPublisher, patch);
    await assert.rejects(assertPublicationReadiness({ ...options, records: [changed] }), /Trusted Publisher/u);
  }
  await assert.rejects(assertPublicationReadiness({ ...options, records: [{ ...record, packageName: '@clowder-ai/other' }] }), /package identity/u);
});

test('a new public package needs readiness even when the publisher step was forgotten', async () => {
  await assert.rejects(assertPublicationReadiness({ ...options, currentDirectories: [], newPublicDirectories: [directory] }), /before merge/u);
});

test('existing publications do not demand fresh account authorization', async () => {
  assert.deepEqual(await assertPublicationReadiness({ ...options, baseDirectories: [directory] }), []);
  assert.deepEqual(await assertPublicationReadiness({ ...options, currentDirectories: [] }), []);
});
