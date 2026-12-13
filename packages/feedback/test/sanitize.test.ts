import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitize, sanitizeThreadText } from '../src/sanitize.js';

test('identity assignments are private in plain and linked text while routing evidence stays usable', () => {
  const input = [
    'ownerId=owner-canary user_id:user-canary thread-id=thread-canary catId:cat-canary',
    '{"accountId":"account-canary", "userId":"name with spaces-canary"}',
    'pluginId=official.feedback reqId=req-3 component=router HTTP 502',
  ].join('\n');
  for (const value of [sanitize(input),sanitizeThreadText(input,'unused-root','linked-1','https://local.test/thread/linked-1')]) {
    assert.doesNotMatch(value,/canary|name with/);
    assert.match(value,/pluginId=official.feedback reqId=req-3 component=router HTTP 502/);
    assert.equal(sanitize(value),value);
  }
});

test('plain diagnostic messages redact Clowder thread identifiers and keep ordinary error codes', () => {
  const message = 'thread thread_owned_0123456789abcdef0123456789abcdef01234567 does not exist; thread_mxly0123abcd8901 THREAD_NOT_FOUND';
  assert.equal(sanitize(message), 'thread [ID] does not exist; [ID] THREAD_NOT_FOUND');
});

test('removes secrets, identity, URL credentials, local roots and private hosts before model input', () => {
  const raw = 'Authorization: Bearer abcdefghijklmnop\napi_key="sk-secret-123456789"\n' +
    'C:\\Users\\Alice\\work\\foo.ts /home/bob/project/a.ts\n' +
    'https://alice:password@internal.corp/path?token=abcd&ok=1\n' +
    'alice@example.com 192.168.1.8 cat_session=uuid-secret';
  const output = sanitize(raw, ['C:\\Users\\Alice\\work']);
  for (const secret of ['abcdefghijklmnop', 'sk-secret', 'Alice', 'bob', 'password', 'internal.corp', 'abcd', 'alice@example.com', '192.168.1.8', 'uuid-secret']) {
    assert.ok(!output.includes(secret), `leaked ${secret}: ${output}`);
  }
  assert.ok(output.includes('foo.ts'));
  assert.equal(sanitize(output), output, 'sanitization must be idempotent');
});

test('retains useful evidence and scrubs structured credential blocks', () => {
  const output = sanitize('request timeout E_CONNRESET\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n"accessToken": "sensitive"');
  assert.ok(output.includes('E_CONNRESET'));
  assert.ok(!output.includes('secret'));
  assert.ok(!output.includes('sensitive'));
});


test('scrubs shared paths, drive paths with spaces and file URIs without stripping relative source locations', () => {
  const raw = [
    '\\\\office-share\\研发组\\报表.docx',
    'D:\\Private Team\\draft.md',
    'E:/Customer Notes/meeting brief.txt',
    'file://fileserver/public/review%20notes.txt',
    'file:///D:/Roadmap%20Team/subdir/doc.ts',
    'packages/api/src/routes/workspace.ts HTTP 403',
  ].join('\n');
  const value = sanitize(raw);
  assert.doesNotMatch(value, /office-share|研发组|报表|Private|Team|draft|Customer|meeting|fileserver|public|Roadmap|subdir/i);
  assert.match(value, /packages\/api\/src\/routes\/workspace\.ts HTTP 403/);
  assert.equal(sanitize(value), value);
});

test('scrubs Windows profile roots with spaces, mixed separators and unexpanded AppData variables', () => {
  const paths = [
    String.raw`C:\Users\测试 用户\AppData\Roaming\clowder\workspace.json`,
    'C:/Users/Alice Test/AppData/Roaming/clowder/other.json',
    String.raw`"%USERPROFILE%\Private Workspace\draft.docx"`,
    String.raw`%APPDATA%\private-profile with spaces\settings.json`,
    String.raw`%LOCALAPPDATA%\other-profile\cache.db`,
  ];
  const result = sanitize(paths.join('\n'));
  assert.doesNotMatch(result, /测试 用户|Alice Test|Private Workspace|private-profile|with spaces|other-profile|%APPDATA%|%USERPROFILE%|%LOCALAPPDATA%/i);
  assert.equal(sanitize(result), result);
});
