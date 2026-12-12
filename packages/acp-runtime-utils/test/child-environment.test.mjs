import assert from 'node:assert/strict';
import { test } from 'node:test';
import { childEnvironment, sanitizeChildNodeOptions } from '../src/child-environment.mjs';

test('strips Host permission flags and keeps other NODE_OPTIONS', () => {
  assert.equal(
    sanitizeChildNodeOptions(
      '--require="C:/uat/isolate-real.cjs" --permission --allow-fs-read=* --allow-addons --trace-warnings',
    ),
    '--require="C:/uat/isolate-real.cjs" --trace-warnings',
  );
});

test('removes NODE_OPTIONS when every option belonged to the Host fence', () => {
  assert.equal(sanitizeChildNodeOptions('--permission --allow-worker'), undefined);
  assert.equal(childEnvironment({ NODE_OPTIONS: '--permission --allow-worker' }).NODE_OPTIONS, undefined);
});

test('childEnvironment copies the environment and leaves unrelated keys intact', () => {
  const source = { PATH: 'C:/bin', NODE_OPTIONS: '--require=x --allow-addons', KIMI_CODE_HOME: 'C:/home' };
  const child = childEnvironment(source);
  assert.deepEqual(child, { PATH: 'C:/bin', NODE_OPTIONS: '--require=x', KIMI_CODE_HOME: 'C:/home' });
  assert.equal(source.NODE_OPTIONS, '--require=x --allow-addons');
});
