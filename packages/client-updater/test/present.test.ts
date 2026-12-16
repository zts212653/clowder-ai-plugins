import assert from 'node:assert/strict';
import test from 'node:test';
import { createUpdateProvider } from '../src/provider.js';
import type { UpdateProviderConfig } from '../src/types.js';

const provider = createUpdateProvider({
  source: 'github-releases',
  owner: 'zts212653',
  repo: 'clowder-ai',
  githubBase: 'https://api.github.com',
  channel: 'stable',
  autoCheck: true,
  autoDownload: true,
} satisfies UpdateProviderConfig);

test('keeps checking and idle phases completely silent', () => {
  assert.equal(provider.present({ phase: 'checking' }), null);
  assert.equal(provider.present({ phase: 'idle' }), null);
});

test('renders the exact single-line downloading status with normalized 0..1 progress', () => {
  assert.deepEqual(provider.present({ phase: 'downloading', version: '1.5.0', progress: 0.48 }), {
    text: '正在更新 v1.5.0 · 48%',
    progress: 0.48,
  });
  assert.deepEqual(provider.present({ phase: 'downloading', version: 'v1.5.0', progress: 1.4 }), {
    text: '正在更新 v1.5.0 · 100%',
    progress: 1,
  });
  assert.deepEqual(provider.present({ phase: 'downloading', version: '1.5.0', progress: -1 }), {
    text: '正在更新 v1.5.0 · 0%',
    progress: 0,
  });
  assert.deepEqual(provider.present({ phase: 'downloading', version: '1.5.0' }), {
    text: '正在更新 v1.5.0',
  });
});

test('renders available, verifying, ready, applying and failed states', () => {
  assert.deepEqual(provider.present({ phase: 'available', version: '1.5.0' }), {
    text: '发现新版本 v1.5.0 · 立即下载',
    action: 'download',
  });
  assert.deepEqual(provider.present({ phase: 'verifying', version: '1.5.0', progress: 1 }), {
    text: '正在校验 v1.5.0',
  });
  assert.deepEqual(provider.present({ phase: 'ready', version: '1.5.0' }), {
    text: 'v1.5.0 已就绪 · 立即重启更新',
    action: 'restart',
  });
  assert.deepEqual(provider.present({ phase: 'applying', version: '1.5.0' }), {
    text: '正在应用 v1.5.0 · 即将重启',
  });
  assert.deepEqual(provider.present({ phase: 'failed', version: '1.5.0' }), {
    text: '更新失败 · 重试',
    action: 'retry',
  });
  assert.deepEqual(provider.present({ phase: 'failed' }), {
    text: '更新失败 · 重试',
    action: 'retry',
  });
});

test('rejects malformed versions instead of rendering injected text', () => {
  assert.equal(provider.present({ phase: 'ready', version: '1.5.0\nrm -rf' }), null);
  assert.equal(provider.present({ phase: 'downloading', version: 'v' }), null);
  assert.equal(provider.present({ phase: 'available' }), null);
  const rendered = provider.present({ phase: 'downloading', version: '1.5.0', progress: 0.5 });
  assert.ok(rendered);
  assert.equal(rendered.text.includes('\n'), false);
});

test('ignores unknown phases', () => {
  assert.equal(provider.present({ phase: 'exploded' as never, version: '1.5.0' }), null);
});
