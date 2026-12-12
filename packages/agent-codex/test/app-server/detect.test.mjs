import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectAppServer } from '../../src/app-server/detect.mjs';

const signal = new AbortController().signal;
const probe = { requestId: 'discovery-1', planId: 'codex-app-server-detect' };

function reason(result) {
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(Object.keys(result).sort(), ['reason', 'status']);
  assert.ok(result.reason.length > 0 && result.reason.length <= 256);
  return result.reason;
}

test('a refused host launch keeps its diagnosable cause instead of the generic version reason', async () => {
  const rejection = Object.assign(new Error('Agent launch workspace is outside its admitted scope'), {
    code: 'launch_rejected',
  });
  const result = reason(await detectAppServer(probe, {
    signal,
    nativeRuntime: { async openProcess() { throw rejection; } },
  }));
  assert.match(result, /^codex_v2_native_spawn_failed: /);
  assert.match(result, /launch_rejected/);
  assert.match(result, /Agent launch workspace is outside its admitted scope/);
});

test('a failed version probe keeps bounded stderr diagnostics on one line', async () => {
  const result = reason(await detectAppServer(probe, {
    signal,
    nativeRuntime: {
      async openProcess() {
        return {
          stdout: [],
          stderr: [Buffer.from('host refused: native carrier unavailable\nsecond line')],
          exit: [{ code: 1 }],
          async endInput() {},
          async terminate() {},
        };
      },
    },
  }));
  assert.match(result, /^codex_v2_native_version_probe_failed: /);
  assert.match(result, /host refused: native carrier unavailable second line/);
});
