import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { validateManifest } from '../discover.mjs'

test('v2 discovery never invents an ACP capability or accepts unsafe entry paths', () => {
  for (const id of ['quick-phrases', 'genoffice']) {
    const url = new URL('../../plugins/' + id + '/clowder-plugin.json', import.meta.url)
    const m = JSON.parse(readFileSync(url, 'utf8'))
    const parsed = validateManifest(m)
    assert.equal(parsed.kind, 'extension')
    assert.equal(parsed.version, '1.0.1')
    assert.equal(parsed.icon, 'assets/icon.png')
    assert.equal(parsed.color, id === 'genoffice' ? '#2563EB' : '#0F766E')
    assert.deepEqual(parsed.capabilities, m.capabilities)
    assert.equal(validateManifest({ ...m, capabilities: [] }), null)
    assert.equal(validateManifest({ ...m, permissions: {} }), null)
    assert.equal(validateManifest({ ...m, mcpServers: [{}] }), null)
    if (m.contentProviders) {
      const bad = structuredClone(m)
      bad.contentProviders[0].extensions.push('.docx')
      assert.equal(validateManifest(bad), null)
    }
    for (const entry of ['../evil.html', 'https://invalid/', '/a.html', 'a.js', '%2e%2e/evil.html']) {
      const bad = structuredClone(m)
      ;(bad.uiSlots ?? bad.contentProviders)[0].entry = entry
      assert.equal(validateManifest(bad), null)
    }
  }
  assert.equal(validateManifest({ id: 'test', name: 'Test', schemaVersion: 2 }), null)
  const hcloud = JSON.parse(readFileSync(new URL('../../plugins/hcloud/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsedHcloud = validateManifest(hcloud)
  assert.equal(parsedHcloud.kind, 'extension')
  assert.equal(parsedHcloud.hasHook, true)
  assert.deepEqual(parsedHcloud.capabilities, ['技能包', '工具生命周期'])
  assert.equal(validateManifest({ ...hcloud, skills: ['../escape'] }), null)
  assert.equal(validateManifest({ ...hcloud, hook: { command: ['node', 'x.mjs'], actions: ['unknown_action'] } }), null)
  const cli = { id: 'test', name: 'Test', binary: { name: 'cli' } }
  assert.equal(validateManifest(cli).kind, 'cli-harness')
  assert.equal(validateManifest({ ...cli, schemaVersion: 3 }), null)

  // Bare installUrl link alone must not advertise 一键安装 or 版本升级.
  const linkOnly = validateManifest({
    ...cli,
    cliUpdate: { installUrl: 'https://example.invalid/download', installHint: 'go to website' },
  })
  assert.equal(linkOnly.capabilities.includes('一键安装'), false)
  assert.equal(linkOnly.capabilities.includes('版本升级'), false)

  // CodeArts advertises full in-app install, upgrade, lifecycle, and direct usage capabilities.
  const codearts = JSON.parse(readFileSync(new URL('../../plugins/codearts/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsedCodearts = validateManifest(codearts)
  assert.equal(parsedCodearts.kind, 'cli-harness')
  for (const cap of ['CLI 运行 (ACP)', '资源库写回', 'API 服务商同步', '用量管理', '一键安装', '版本升级', '工具生命周期']) {
    assert.ok(parsedCodearts.capabilities.includes(cap), `expected codearts capability ${cap}, got ${parsedCodearts.capabilities.join(', ')}`)
  }

  // ZCode ships inside a desktop app: an outbound link only, so no install or upgrade capability.
  const zcode = JSON.parse(readFileSync(new URL('../../plugins/zcode-acp/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsedZcode = validateManifest(zcode)
  assert.equal(parsedZcode.kind, 'cli-harness')
  for (const cap of ['CLI 运行 (ACP)', '资源库写回', 'API 服务商同步']) assert.ok(parsedZcode.capabilities.includes(cap), cap)
  for (const cap of ['一键安装', '版本升级']) assert.equal(parsedZcode.capabilities.includes(cap), false, cap)

  // MiniMax Code is a zero-code ACP harness with hook-based login tracking and direct quota.
  const mcode = JSON.parse(readFileSync(new URL('../../plugins/mcode/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsedMcode = validateManifest(mcode)
  assert.equal(parsedMcode.kind, 'cli-harness')
  assert.equal(parsedMcode.hasHook, true)
  assert.deepEqual(parsedMcode.capabilities, ['CLI 运行 (ACP)', '多账号隔离', '用量管理', '一键安装', '版本升级'])
  assert.equal(validateManifest({ ...mcode, binary: {} }), null)
  const collection = JSON.parse(readFileSync(new URL('../../clowder-plugins.json', import.meta.url), 'utf8'))
  assert.ok(collection.plugins.some((entry) => entry.id === 'mcode' && entry.path === 'plugins/mcode'))
  // Qoder is a manifest-only ACP CLI harness.
  const manifest = JSON.parse(readFileSync(new URL('../../plugins/qoder/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsed = validateManifest(manifest)
  assert.equal(parsed.kind, 'cli-harness')
  assert.equal(parsed.hasHook, false)
  assert.deepEqual(parsed.capabilities, ['CLI 运行 (ACP)'])
  // Qoder CN is a manifest-only ACP CLI harness.
  const manifestQoderCn = JSON.parse(readFileSync(new URL('../../plugins/qoder-cn/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsedQoderCn = validateManifest(manifestQoderCn)
  assert.equal(parsedQoderCn.kind, 'cli-harness')
  assert.equal(parsedQoderCn.hasHook, false)
  assert.deepEqual(parsedQoderCn.capabilities, ['CLI 运行 (ACP)'])
  const qoderCollection = JSON.parse(readFileSync(new URL('../../clowder-plugins.json', import.meta.url), 'utf8'))
  assert.ok(qoderCollection.plugins.some((entry) => entry.id === 'qoder' && entry.path === 'plugins/qoder'))
  const qoderCnCollection = JSON.parse(readFileSync(new URL('../../clowder-plugins.json', import.meta.url), 'utf8'))
  assert.ok(qoderCnCollection.plugins.some((entry) => entry.id === 'qoder-cn' && entry.path === 'plugins/qoder-cn'))

  // ChatGPT Dot runs in ChatGPT's cloud: there is nothing to install or upgrade here, and usage counts towards the ChatGPT plan.
  const dot = JSON.parse(readFileSync(new URL('../../plugins/chatgpt-dot/clowder-plugin.json', import.meta.url), 'utf8'))
  const parsedDot = validateManifest(dot)
  assert.equal(parsedDot.kind, 'cli-harness')
  assert.equal(parsedDot.hasHook, true)
  assert.deepEqual(parsedDot.capabilities, ['CLI 运行 (ACP)', '猫咖主题', '工具生命周期', '配置表单'])
  assert.ok(collection.plugins.some((entry) => entry.id === 'chatgpt-dot' && entry.path === 'plugins/chatgpt-dot'))
})
