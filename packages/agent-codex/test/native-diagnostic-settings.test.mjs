import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CODEX_SERVED_MODEL_RUST_LOG_DEFAULT,
  CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES,
  prepareNativeDiagnostics,
} from '../src/native-served-model.mjs';

test('only the Host observation switch enables tracing; both Codex transports keep the operator log filter', () => {
  const setting = 'CLOWDER_AGENT_OBSERVE_SERVED_MODEL';
  const disabled = { RUST_LOG: 'info' };
  assert.equal(prepareNativeDiagnostics(disabled), false);
  assert.deepEqual(disabled, { RUST_LOG: 'info' });
  const defaults = { [setting]: '1' };
  assert.equal(prepareNativeDiagnostics(defaults), true);
  assert.deepEqual(defaults, { RUST_LOG: CODEX_SERVED_MODEL_RUST_LOG_DEFAULT });
  assert.match(defaults.RUST_LOG, /^error,/);
  const [sse, ws] = CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES;
  for (const existing of ['codex_core=info', 'codex_core=info,' + sse, 'codex_core=info,' + sse + ',' + ws]) {
    const requested = { [setting]: '1', RUST_LOG: existing };
    assert.equal(prepareNativeDiagnostics(requested), true);
    assert.deepEqual(requested, { RUST_LOG: 'codex_core=info,' + sse + ',' + ws });
  }
});
