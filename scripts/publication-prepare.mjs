import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function buildForPublication(manifest) {
  assert.match(manifest.name, /^@clowder-ai\/[a-z0-9-]+$/u);
  const script = Object.hasOwn(manifest.scripts ?? {}, 'build:release') ? 'build:release' : 'build';
  for (const args of [['--filter', `${manifest.name}^...`, 'build'], ['--filter', manifest.name, 'run', script]]) {
    const result = spawnSync('pnpm', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(result.status, 0, `Publication build failed: ${result.stdout}\n${result.stderr}`);
  }
}

/** Observe a real package-specific exchange; never return or persist credentials. */
export async function inspectPackageTrust(packageName, { env = process.env, fetchFn = fetch } = {}) {
  assert.match(packageName, /^@clowder-ai\/[a-z0-9-]+$/u);
  assert.equal(env.GITHUB_ACTIONS, 'true', 'Trust must be checked on an actual GitHub runner');
  assert.equal(env.GITHUB_REPOSITORY, 'zts212653/clowder-ai-plugins');
  assert.match(env.GITHUB_WORKFLOW_REF ?? '', /^zts212653\/clowder-ai-plugins\/\.github\/workflows\/contract-ci\.yml@refs\/heads\/[a-zA-Z0-9/_.-]+$/u);
  assert.ok(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'The runner needs id-token: write');
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', 'npm:registry.npmjs.org');
  const identityResponse = await fetchFn(url, { headers: {
    authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
  }, signal: AbortSignal.timeout(30_000) });
  assert.ok(identityResponse.ok, `GitHub identity request failed: HTTP ${identityResponse.status}`);
  const identity = await identityResponse.json(); assert.equal(typeof identity.value, 'string');
  const escaped = packageName.replace('/', '%2f'); // npm-package-arg's scoped escapedName
  const response = await fetchFn(`https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${escaped}`, {
    method: 'POST', headers: { authorization: `Bearer ${identity.value}` }, signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  return { packageName, repository: env.GITHUB_REPOSITORY, workflow: 'contract-ci.yml', environment: null,
    headSha: env.GITHUB_SHA, run: `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`,
    status: response.status, accepted: response.ok && typeof result.token === 'string' && result.token.length > 0,
    published: false, credentialsPersisted: false };
}

async function prepare(directory, output) {
  assert.match(directory ?? '', /^packages\/[a-z0-9-]+$/u, 'Choose one exact package directory');
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.match(process.env.EXPECTED_INTEGRITY ?? '', /^sha512-[a-zA-Z0-9+/]{86}==$/u, 'Provide the reviewed exact archive integrity');
  const manifest = JSON.parse(await readFile(`${directory}/package.json`, 'utf8'));
  assert.notEqual(manifest.private, true, 'A private package cannot be prepared for public release');
  assert.match(manifest.name, /^@clowder-ai\/[a-z0-9-]+$/u);
  assert.match(manifest.version, /^\d+\.\d+\.\d+-[a-zA-Z0-9.-]+$/u, 'First-publication preparation is prerelease-only');
  assert.equal(manifest.repository?.url, 'https://github.com/zts212653/clowder-ai-plugins.git');
  buildForPublication(manifest);
  const packed = spawnSync(process.execPath, ['scripts/pack-publish-artifact.mjs', directory, output], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(packed.status, 0, packed.stderr);
  const [artifact] = JSON.parse(packed.stdout);
  assert.equal(artifact.name, manifest.name); assert.equal(artifact.version, manifest.version);
  assert.match(artifact.filename, /^[a-zA-Z0-9._-]+\.tgz$/u);
  const bytes = await readFile(join(output, artifact.filename));
  assert.equal(artifact.integrity, `sha512-${createHash('sha512').update(bytes).digest('base64')}`);
  assert.equal(artifact.integrity, process.env.EXPECTED_INTEGRITY, 'Prepared archive must match the reviewed original');
  const npmRoot = spawnSync('npm', ['root', '--global'], { encoding: 'utf8' });
  assert.equal(npmRoot.status, 0, npmRoot.stderr);
  const require = createRequire(join(npmRoot.stdout.trim(), 'npm/package.json'));
  const { generateProvenance, verifyProvenance } = require('./node_modules/libnpmpublish/lib/provenance.js');
  const npa = require('./node_modules/npm-package-arg');
  const subject = { name: npa.toPurl(npa(`${manifest.name}@${manifest.version}`)),
    digest: { sha512: createHash('sha512').update(bytes).digest('hex') } };
  const bundle = await generateProvenance([subject], {});
  const provenancePath = join(output, `${artifact.filename}.sigstore.json`);
  await writeFile(provenancePath, JSON.stringify(bundle, null, 2));
  await verifyProvenance(subject, provenancePath);
  await writeFile(join(output, 'artifact.json'), JSON.stringify({ ...artifact,
    sha256: createHash('sha256').update(bytes).digest('hex'), headSha: process.env.GITHUB_SHA,
    published: false, credentialsPersisted: false }, null, 2));
  // A rejected exchange is recorded, then reported as a real failed check.
  // The signed original is still uploaded by the workflow's always() step.
  const trust = await inspectPackageTrust(manifest.name);
  await writeFile(join(output, 'package-trust.json'), JSON.stringify(trust, null, 2));
  assert.equal(trust.accepted, true, `${manifest.name}: package-specific OIDC exchange rejected (HTTP ${trust.status})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [directory, output, ...extra] = process.argv.slice(2); assert.equal(extra.length, 0);
  assert.ok(output, 'Use the runner artifact directory');
  await prepare(directory, output);
}
