import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterCliArgs, helpSupportsServe, probeCliCapabilities } from '../src/capabilities.mjs';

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

test('a command-only help table confirms serve without filtering unlisted CLI flags', async () => {
  const help = '  serve  Start server\n  models  List models';
  const args = ['-e', 'if (process.argv[2] === "--help") process.stdout.write(process.argv[1])', '--', help];
  const caps = await probeCliCapabilities(process.execPath, args, { env: { SystemRoot: process.env.SystemRoot } });
  assert.equal(caps.supportsServe, true);
  assert.equal(caps.help, '');
  assert.deepEqual(filterCliArgs(['--model', 'local'], caps.help), { args: ['--model', 'local'], dropped: [] });
});
