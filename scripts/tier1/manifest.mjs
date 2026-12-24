import Ajv from 'ajv'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

// The least-privilege subset of Contract A needed by these extension surfaces.
// Reject sidecars, hooks, additional entry points and unrelated capabilities.
export function checkPlugin(url, id, slot) {
  const read = (path) => readFileSync(new URL('../' + path, url), 'utf8')
  const m = JSON.parse(read('clowder-plugin.json'))
  const type = slot ? 'uiSlots' : 'contentProviders'
  const capability = slot ? 'ui-slot' : 'content-provider'
  const names = { type: 'string', minLength: 1, maxLength: 100 }
  const surface = {
    title: names,
    entry: { const: 'dist/index.html' },
    ...(slot
      ? { slot: { const: slot } }
      : {
          extensions: {
            type: 'array',
            minItems: 3,
            maxItems: 3,
            uniqueItems: true,
            items: { enum: ['.docx', '.pptx', '.xlsx'] },
          },
        }),
  }
  const object = (properties) => ({
    type: 'object',
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
  })
  const properties = {
    schemaVersion: { const: 2 },
    id: { const: id },
    kind: { const: 'extension' },
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
    name: names,
    description: names,
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    icon: { type: 'string', pattern: '^assets/[a-z0-9._-]+\\.png$' },
    capabilities: { const: [capability] },
    [type]: { type: 'array', minItems: 1, maxItems: 1, items: object(surface) },
  }
  const schema = object(properties)
  schema.required = schema.required.filter((key) => key !== 'color' && key !== 'icon')
  const validate = new Ajv({ strict: true }).compile(schema)
  assert.ok(validate(m), JSON.stringify(validate.errors))
  for (const patch of [
    { schemaVersion: 1 },
    { hooks: ['turn.after'] },
    { capabilities: ['mcp-server'] },
    { [type]: [{ ...m[type][0], entry: '../other/index.html' }] },
    { icon: '../icon.png' },
    { icon: 'assets/icon.jpg' },
    { icon: '/assets/icon.png' },
    { color: '2563EB' },
    { color: '#2563E' },
  ]) {
    assert.equal(validate({ ...m, ...patch }), false)
  }
  if (m.icon) {
    const png = readFileSync(new URL('../' + m.icon, url))
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR')
    assert.equal(png.readUInt32BE(16), 128)
    assert.equal(png.readUInt32BE(20), 128)
    assert.equal(png[24], 8)
    assert.equal(png[25], 6)
  }
  const entries = JSON.parse(read('../../clowder-plugins.json')).plugins.filter((p) => p.id === id)
  assert.deepEqual(entries, [{ id, path: 'plugins/' + id, name: m.name, description: m.description }])
  const html = read(m[type][0].entry).replace(/\r\n/g, '\n')
  assert.doesNotMatch(html, /<script[^>]+src=|<link\b|<iframe\b/i)
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1)
  assert.ok(
    html.includes("script-src 'sha256-" + createHash('sha256').update(scripts[0][1]).digest('base64') + "'"),
  )
  assert.ok(html.includes("default-src 'none'"))
}
