import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildCodexNativeEffectGuardArgs, CODEX_NATIVE_GUARD_HOOK_KEY, nativeEffectGuardHookHash } from '../../src/app-server/native-effect-guard.mjs';

test('native hook trust uses the Codex session layer and the exact shell command', () => {
  const windows = process.platform === 'win32';
  const node = windows ? String.raw`D:\Node ‘Install’\node.exe` : '/runtime/node';
  const effects = windows ? String.raw`E:\Hook Files\effect's.mjs` : "/runner/hook's/effects.mjs";
  const secrets = windows ? String.raw`E:\Hook Files\‚secret‛.mjs` : "/runner/hook's/secrets.mjs";
  const layer = windows ? String.raw`C:\<session-flags>\config.toml` : '/<session-flags>/config.toml';
  const expectedEffects = windows
    ? String.raw`& 'D:\Node ‘‘Install’’\node.exe' 'E:\Hook Files\effect''s.mjs'`
    : `'${node}' '/runner/hook'"'"'s/effects.mjs'`;
  const expectedSecrets = windows
    ? String.raw`& 'D:\Node ‘‘Install’’\node.exe' 'E:\Hook Files\‚‚secret‛‛.mjs'`
    : `'${node}' '/runner/hook'"'"'s/secrets.mjs'`;

  const [flag, feature, hookFlag, config] = buildCodexNativeEffectGuardArgs({ effects, secrets }, node);
  assert.deepEqual([flag, feature, hookFlag], ['--config', 'features.hooks=true', '--config']);
  assert.equal(CODEX_NATIVE_GUARD_HOOK_KEY, `${layer}:pre_tool_use:0:0`);
  for (const [event, index, matcher, command] of [
    ['pre_tool_use', 0, 'Bash|Edit|Write', expectedEffects],
    ['pre_tool_use', 1, '^Bash$', expectedSecrets],
    ['post_tool_use', 0, '^Bash$', expectedSecrets],
  ]) {
    const stateKey = JSON.stringify(`${layer}:${event}:${index}:0`);
    const hash = JSON.stringify(nativeEffectGuardHookHash(command, event, matcher));
    assert.ok(config.includes(`command=${JSON.stringify(command)}`));
    assert.ok(config.includes(`${stateKey}={enabled=true,trusted_hash=${hash}}`));
  }
});
