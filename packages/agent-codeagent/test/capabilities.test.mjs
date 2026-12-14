import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  filterCliArgs,
  helpSupportsAuth,
  helpSupportsServe,
  parseAuthStatus,
  probeAuthStatus,
  probeCliCapabilities,
  resolveLoginState,
} from '../src/capabilities.mjs';

test('detects serve in the command column of English and Chinese help', () => {
  for (const help of [
    'Options:\n  --acp    Use ACP\nCommands:\n  serve [options]  Start the server',
    '  \x1b[1mAvailable Commands:\x1b[0m  \r\n\tmodels\tList models\r\n\t\x1b[32mserve\x1b[0m\tStart server\r\n',
    '选项：\n  --acp  供编辑器使用\n可用命令：\n  serve 启动服务',
    'Commands\n  serve\tStart the server\nOptions\n  --help',
    'Commands:\n  serve\nOptions:\n  --help',
  ]) {
    assert.equal(helpSupportsServe(help), true, help);
  }
});

test('keeps compact command tables without a heading', () => {
  for (const help of [
    'serve',
    'Usage: tool [command]\n  models  Show models\n  serve  Start server',
    '  serve [options]\r\n  help',
  ]) {
    assert.equal(helpSupportsServe(help), true, help);
  }
});

test('ignores options, prose and lines wrapped into the description column', () => {
  for (const help of [
    '',
    'Options:\n  --acp    Use ACP to serve editors',
    'Options:\r\n  --acp    Use ACP to\r\n           serve editor clients\r\n',
    '选项：\n  --acp  开启协议\n  serve 仅用于说明',
    '  --acp    Use ACP to\n           serve  editor clients',
    'Commands:\n  chat   Open a session to\n         serve editor clients',
    'Commands:\n  models  Show models\nOptions:\n  --acp\n  \x1b[32mserve\x1b[0m editor clients',
    'Examples:\n  serve [options]',
    'serve editor clients',
    'Commands:\n  --serve  Flag\n  server   Another command\n  serve-here  Another command',
  ]) {
    assert.equal(helpSupportsServe(help), false, help);
  }
});

test('detects only an explicitly declared auth command, not authentication prose', () => {
  for (const help of [
    'Commands:\n  auth  Show authentication status',
    'Commands:\n  auth [command]  Manage authentication',
    '\tauth\tShow authentication status',
    'Available commands:\n  models  List models\n  auth    Sign in, sign out',
    '  auth  Show authentication status',
  ]) {
    assert.equal(helpSupportsAuth(help), true, help);
  }
  for (const help of [
    '',
    'Options:\n  --auth  Configure authentication',
    'Authentication required. Run codeagent auth login',
    'Commands:\n  chat  Open a session to\n        auth is required first',
    'Commands:\n  authentication  Manage authentication',
    'auth required',
    '  auth login',
  ]) {
    assert.equal(helpSupportsAuth(help), false, help);
  }
});

test('parses only structured loggedIn booleans with compatible exit codes', () => {
  assert.equal(parseAuthStatus('{"loggedIn":true}', 0), true);
  assert.equal(parseAuthStatus('{"loggedIn":false}', 0), false);
  assert.equal(parseAuthStatus('{"loggedIn":false}\n', 1), false);
  assert.equal(parseAuthStatus('{"loggedIn":true,"account":"secret"}', 0), true);
  assert.equal(parseAuthStatus('warning\n{"loggedIn":true}\n', 0), true);
  // Wrong exit-code pairs, non-booleans and prose carry no proof.
  assert.equal(parseAuthStatus('{"loggedIn":true}', 1), null);
  assert.equal(parseAuthStatus('{"loggedIn":false}', 2), null);
  assert.equal(parseAuthStatus('{"loggedIn":"false"}', 0), null);
  assert.equal(parseAuthStatus('{"loggedIn":0}', 1), null);
  assert.equal(parseAuthStatus('Authentication required. codeagent auth login', 0), null);
  assert.equal(parseAuthStatus('', 0), null);
});

test('auth status is bounded and returns only state, never captured output', async () => {
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH };
  const falseScript =
    "if (process.argv.slice(1).join(' ') === 'auth status') { console.log(JSON.stringify({loggedIn:false, account:'secret'})); process.exit(1); }";
  assert.deepEqual(
    await probeAuthStatus(process.execPath, ['-e', falseScript], { env, timeoutMs: 2_000 }),
    { state: 'logged-out' },
  );

  const textScript =
    "if (process.argv.slice(1).join(' ') === 'auth status') { console.log('secret auth text'); process.exit(0); }";
  assert.deepEqual(
    await probeAuthStatus(process.execPath, ['-e', textScript], { env, timeoutMs: 2_000 }),
    { state: 'unknown', reason: 'auth_status_unrecognized' },
  );

  const slowScript = 'setInterval(() => {}, 1000);';
  assert.deepEqual(
    await probeAuthStatus(process.execPath, ['-e', slowScript], { env, timeoutMs: 150 }),
    { state: 'unknown', reason: 'auth_status_timeout' },
  );
});

test('a confirmed logout wins over cached files but explicit API-key auth stays usable', () => {
  assert.equal(resolveLoginState({ state: 'logged-in' }, {}), 'ready');
  assert.equal(
    resolveLoginState({ state: 'logged-out' }, { hasCredentials: true, hasApiKey: false }),
    'login-required-confirmed',
  );
  assert.equal(resolveLoginState({ state: 'logged-out' }, { hasApiKey: true }), 'ready');
  assert.equal(resolveLoginState({ state: 'unknown' }, { hasCredentials: true }), 'ready');
  assert.equal(resolveLoginState(undefined, {}), 'login-required');
});

test('a command-only help table confirms serve without filtering unlisted CLI flags', async () => {
  const help = '  serve  Start server\n  models  List models';
  const args = ['-e', 'if (process.argv[2] === "--help") process.stdout.write(process.argv[1])', '--', help];
  const caps = await probeCliCapabilities(process.execPath, args, { env: { SystemRoot: process.env.SystemRoot } });
  assert.equal(caps.supportsServe, true);
  assert.equal(caps.help, '');
  assert.deepEqual(filterCliArgs(['--model', 'local'], caps.help), { args: ['--model', 'local'], dropped: [] });
});
