import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultIssueCreateUrl, defaultProject, parseSettings } from '../dist/config.js';
import { configureAllowedOrigins, sanitize } from '../dist/sanitize.js';

test('defaults target the CodeHub project and its new-issue page', () => {
  assert.deepEqual(parseSettings(undefined, undefined), {
    project: defaultProject,
    issueCreateUrl: defaultIssueCreateUrl,
    origin: 'https://open.codehub.huawei.com',
  });
  assert.throws(() => parseSettings('other/project', defaultIssueCreateUrl), /项目路径匹配/);
  assert.throws(() => parseSettings(undefined, 'https://user:pass@open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new'), /认证信息/);
  assert.throws(() => parseSettings(undefined, 'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new?body=secret'), /查询参数/);
  assert.throws(() => parseSettings(undefined, 'http://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new'), /HTTPS/);
});

test('sanitizer only keeps configured HTTPS origins and rejects look-alikes', () => {
  configureAllowedOrigins([defaultIssueCreateUrl]);
  assert.equal(
    sanitize('https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new?token=secret'),
    'https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new',
  );
  for (const value of [
    'https://open.codehub.huawei.com.evil.test/x',
    'https://open.codehub.huawei.com@evil.test/x',
    'https://user:pass@open.codehub.huawei.com/x',
    'http://open.codehub.huawei.com/x',
    'https://evil.test/open.codehub.huawei.com',
  ]) {
    assert.equal(sanitize(value), '[URL]', value);
  }
});

test('changing the configured origin immediately changes the allow-list', () => {
  configureAllowedOrigins(['https://other.example/issues/new']);
  assert.equal(sanitize('https://other.example/a/b'), 'https://other.example/a/b');
  assert.equal(sanitize('https://open.codehub.huawei.com/a/b'), '[URL]');
  configureAllowedOrigins([defaultIssueCreateUrl]);
});

test('sanitizer removes credentials, paths, identities and internal ids', () => {
  const text = sanitize([
    'Authorization: Bearer abc.def.ghi',
    'api_key = sk-1234567890abcdef',
    'C:\\Users\\alice\\project\\secret.log',
    '/home/bob/project/x',
    'alice@example.com',
    '10.1.2.3',
    '123e4567-e89b-12d3-a456-426614174000',
  ].join('\n'));
  assert.doesNotMatch(text, /abc\.def\.ghi|sk-1234567890abcdef|alice|bob|10\.1\.2\.3|123e4567/i);
  assert.match(text, /\[REDACTED\]/);
  assert.match(text, /\[HOME\]/);
  assert.match(text, /\[EMAIL\]/);
  assert.match(text, /\[IP\]/);
  assert.match(text, /\[ID\]/);
});
