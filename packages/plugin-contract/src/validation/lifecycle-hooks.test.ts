import assert from 'node:assert/strict';
import test from 'node:test';

import { isSessionInitResult, isTurnInitResult } from '../lifecycle-hooks.js';
import { validateManifest } from './manifest.js';

const hooks = ['session.init', 'turn.init', 'turn.ended'] as const;
const declaration = { type: 'lifecycle-hook', id: 'example', hook: 'turn.init', method: 'collect' };

function manifest(contribution: Record<string, unknown> = declaration) {
  return {
    pluginId: 'dev.clowder.hook-example',
    version: '1.0.0',
    contractVersion: '0.4.0-candidate.3',
    name: 'Hook example',
    runtime: { transport: 'builtin' },
    contributions: [contribution],
    features: [{
      id: 'hooks',
      name: 'Hooks',
      resources: [],
      contributions: [{ type: 'lifecycle-hook', id: 'example' }],
    }],
  };
}

test('lifecycle hook contributions admit the three phases and integer dispatch settings', () => {
  for (const hook of hooks) {
    assert.equal(validateManifest(manifest({ ...declaration, hook, timeoutMs: 250, priority: 0 })).valid, true);
  }
});

test('lifecycle hook contributions require a runtime, feature owner, and bounded declaration fields', () => {
  for (const value of [
    { ...manifest(), runtime: undefined },
    { ...manifest(), features: [{ id: 'hooks', name: 'Hooks', resources: [] }] },
    manifest({ ...declaration, hook: 'unknown' }),
    manifest({ ...declaration, method: '' }),
    manifest({ ...declaration, timeoutMs: 0 }),
    manifest({ ...declaration, priority: 0.5 }),
    manifest({ ...declaration, unexpected: true }),
  ]) {
    assert.equal(validateManifest(value).valid, false);
  }
});

test('lifecycle hook results validate typed fragments and receipts at the dispatch boundary', () => {
  assert.equal(isSessionInitResult({ fragments: [{ id: 'a', section: 'identity_context', text: 'hi', fingerprint: 'a1' }] }), true);
  assert.equal(isSessionInitResult({ fragments: [{ id: 'a', section: 'other', text: 'hi', fingerprint: 'a1' }] }), false);
  assert.equal(isTurnInitResult({
    fragments: [{ id: 'a', tier: 'hint', text: 'hi', sourceRefs: ['a'], maxChars: 10 }],
    receipts: [{ hookId: 'example', opaqueRef: 'a1' }],
  }), true);
  assert.equal(isTurnInitResult({ fragments: [], receipts: [{ hookId: 'example' }] }), false);
});
