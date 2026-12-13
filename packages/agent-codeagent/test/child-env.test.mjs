import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildCliChildEnv,
  hasUsableProfileLogin,
  prepareChildLaunchEnv,
} from '../src/config.mjs';

const CONFIG_ENV = 'CODEAGENT3_CONFIG_DIR';
const TOKEN_KEYS = ['CODEAGENT3_X_AUTH_TOKEN', 'codeagent3_x_auth_token', 'CodeAgent3_X_Auth_Token'];

async function makeConfigDir(t, credentials) {
  const dir = await mkdtemp(join(tmpdir(), 'ca-child-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (credentials) {
    await writeFile(join(dir, '.credentials.json'), JSON.stringify(credentials), 'utf8');
  }
  return dir;
}

function baseEnv() {
  return {
    KEEP_ME: 'operator',
    [TOKEN_KEYS[0]]: 'synthetic-env-token',
    [TOKEN_KEYS[1]]: 'synthetic-env-token',
    [TOKEN_KEYS[2]]: 'synthetic-env-token',
    CODEAGENT_HUB_SESSION_ID: 'synthetic-session',
    codeagent_hub_port: '0',
    CODEAGENT_HUB_TOKEN: 'synthetic-token',
    CODEAGENT3_LAUNCHER_PID: '4242',
    codeagent3_launcher_pid: '4242',
  };
}

function cliEnv(configDir, extra = {}) {
  return buildCliChildEnv(
    { hostHome: join(configDir, '..'), nativeEnvironment: { [CONFIG_ENV]: configDir } },
    { baseEnv: { ...baseEnv(), ...extra } },
  );
}

test('the CLI child drops every hub/launcher marker and leaves other keys alone', async (t) => {
  const configDir = await makeConfigDir(t, null);
  const original = baseEnv();
  const env = cliEnv(configDir, original);

  for (const key of Object.keys(original)) {
    if (key === 'KEEP_ME' || TOKEN_KEYS.includes(key)) continue;
    assert.equal(key in env, false, `${key} leaked into the child`);
  }
  assert.equal(env.KEEP_ME, 'operator');
  assert.equal(env[CONFIG_ENV], configDir);
  assert.equal(original.CODEAGENT_HUB_SESSION_ID, 'synthetic-session');
});

test('environment-only login is kept when the selected config has no credentials', async (t) => {
  const configDir = await makeConfigDir(t, null);
  const env = cliEnv(configDir);
  for (const key of TOKEN_KEYS) assert.equal(env[key], 'synthetic-env-token');
  assert.equal(hasUsableProfileLogin(configDir), false);

  const emptyDir = await makeConfigDir(t, {});
  assert.equal(prepareChildLaunchEnv({ [TOKEN_KEYS[0]]: 'x' }, emptyDir)[TOKEN_KEYS[0]], 'x');
});

test('a marker or entry without auth material does not displace the env token', async (t) => {
  const markerDir = await makeConfigDir(t, { accountId: 'synthetic-account', xAuthExpires: Date.now() + 60_000 });
  const noMaterial = await makeConfigDir(t, { idaasOAuth: { accountId: 'synthetic-account' } });
  const claudeOnly = await makeConfigDir(t, { claudeAiOauth: { accessToken: 'synthetic-material' } });

  for (const dir of [markerDir, noMaterial, claudeOnly]) {
    assert.equal(hasUsableProfileLogin(dir), false);
    const env = cliEnv(dir);
    for (const key of TOKEN_KEYS) assert.equal(env[key], 'synthetic-env-token');
  }
});

test('usable idaas credentials drop every case variant of the auth override', async (t) => {
  const future = Date.now() + 60_000;
  const configDir = await makeConfigDir(t, {
    idaasOAuth: { accountId: 'synthetic-account', xAuthToken: 'synthetic-material', xAuthExpires: future },
  });
  assert.equal(hasUsableProfileLogin(configDir), true);
  const env = cliEnv(configDir);
  for (const key of TOKEN_KEYS) assert.equal(key in env, false, `${key} survived usable login`);
  assert.equal(env.KEEP_ME, 'operator');
});

test('expired idaas credentials without renewal keep the env token', async (t) => {
  const past = Date.now() - 60_000;
  const configDir = await makeConfigDir(t, {
    idaasOAuth: { accountId: 'synthetic-account', accessToken: 'synthetic-material', xAuthExpires: past },
  });
  assert.equal(hasUsableProfileLogin(configDir), false);
  const env = cliEnv(configDir);
  for (const key of TOKEN_KEYS) assert.equal(env[key], 'synthetic-env-token');
});

test('expired idaas credentials with mtoken stay usable', async (t) => {
  const past = Date.now() - 60_000;
  const configDir = await makeConfigDir(t, {
    idaasOAuth: {
      accountId: 'synthetic-account',
      xAuthToken: 'synthetic-material',
      xAuthExpires: past,
      mtoken: 'synthetic-renewal',
    },
  });
  assert.equal(hasUsableProfileLogin(configDir), true);
  const env = cliEnv(configDir);
  for (const key of TOKEN_KEYS) assert.equal(key in env, false);
});

test('devuc refresh material and custom config locations are honored', async (t) => {
  const configDir = await makeConfigDir(t, {
    devUCOAuth: { accountId: 'synthetic-account', refreshToken: 'synthetic-material', xAuthExpires: Date.now() - 60_000 },
  });
  assert.equal(hasUsableProfileLogin(configDir), true);
  const env = cliEnv(configDir);
  assert.equal(env[CONFIG_ENV], configDir);
  for (const key of TOKEN_KEYS) assert.equal(key in env, false);
});

test('an unreadable credentials file falls back to environment login', async (t) => {
  const configDir = await makeConfigDir(t, null);
  await writeFile(join(configDir, '.credentials.json'), '{not json', 'utf8');
  assert.equal(hasUsableProfileLogin(configDir), false);
  const env = cliEnv(configDir);
  for (const key of TOKEN_KEYS) assert.equal(env[key], 'synthetic-env-token');
});
