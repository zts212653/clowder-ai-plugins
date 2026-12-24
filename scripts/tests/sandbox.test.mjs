import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mount } from '../tier1/browser.mjs'

const read = (name) => readFile(new URL('../tier1/' + name + '.js', import.meta.url), 'utf8')
const frameUrl = 'https://air.test/api/v1/plugins/mock/view/dist/index.html'
const source =
  '<div id="app"><output>pending</output></div><script>' +
  ((await read('bridge')) + '\n' + (await read('storage')).replace(/^import .*$/gm, '')).replaceAll(
    'export function',
    'function',
  ) +
  'window.api = { request: bridge("readScopedContext"), store: jsonStore("mock") }</script>'

async function reloadFrame(frame) {
  await frame.goto(frameUrl)
  await frame.locator('#app > *').first().waitFor({ state: 'attached' })
}

test('opaque iframe validates origin, source, request ID and allowlisted intent', async (t) => {
  const { frame, page, errors, requests } = await mount(t, 'mock', { source, respond: () => null })
  assert.equal(await frame.evaluate(() => window.origin), 'null')
  assert.equal(await frame.evaluate(() => window.api.request('openWork').catch(() => true)), true)
  assert.equal(await frame.evaluate(() => window.api.request('readPluginState').catch(() => true)), true)
  await frame.evaluate(() => {
    window.api.request('readScopedContext').then((data) => (document.querySelector('output').value = data))
  })
  await page.waitForFunction(() => window.calls.length === 1)
  const id = await page.evaluate(() => window.calls[0].requestId)
  await frame.evaluate((id) => {
    const data = { requestId: id, ok: true, result: 'forged' }
    dispatchEvent(new MessageEvent('message', { source: parent, origin: 'https://foreign.test', data }))
    dispatchEvent(new MessageEvent('message', { source: window, origin: location.origin, data }))
    dispatchEvent(
      new MessageEvent('message', {
        source: parent,
        origin: location.origin,
        data: { ...data, requestId: id + '-old' },
      }),
    )
  }, id)
  await page.evaluate(
    (id) =>
      document
        .querySelector('iframe')
        .contentWindow.postMessage({ requestId: id, ok: true, result: 'accepted' }, '*'),
    id,
  )
  await frame.waitForFunction(() => document.querySelector('output').value !== 'pending')
  assert.equal(await frame.locator('output').innerText(), 'accepted')
  assert.deepEqual(errors, [])
  assert.deepEqual(requests, [])
})

test('state bridge follows the W5 contract, survives an iframe reload and clears with null', async (t) => {
  const { frame, page, errors, requests } = await mount(t, 'mock', { source })
  assert.deepEqual(await frame.evaluate(() => window.api.request('readScopedContext')), {})
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  assert.equal(await frame.evaluate(() => window.api.store.load()), null)
  await frame.evaluate(() => window.api.store.save({ text: '保留\n换行', list: [1, 2] }))
  assert.deepEqual(await frame.evaluate(() => window.api.store.load()), {
    text: '保留\n换行',
    list: [1, 2],
  })
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  const calls = await page.evaluate(() => window.calls)
  const writes = calls.filter((m) => m.intent === 'writePluginState')
  assert.equal(writes.length, 1)
  assert.deepEqual(Object.keys(writes[0]).sort(), ['intent', 'requestId', 'value'])
  assert.equal(writes[0].value, JSON.stringify({ text: '保留\n换行', list: [1, 2] }))
  assert.equal(Object.keys(calls.find((m) => m.intent === 'readPluginState')).includes('pluginId'), false)
  assert.equal(await page.evaluate(() => window.pluginState), writes[0].value)
  await reloadFrame(frame)
  assert.deepEqual(await frame.evaluate(() => window.api.store.load()), {
    text: '保留\n换行',
    list: [1, 2],
  })
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  await frame.evaluate(() => window.api.store.save(null))
  assert.equal(await frame.evaluate(() => window.api.store.load()), null)
  assert.equal(await page.evaluate(() => window.pluginState), null)
  await reloadFrame(frame)
  assert.equal(await frame.evaluate(() => window.api.store.load()), null)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('standalone pages keep localStorage persistence and clearing', async (t) => {
  const { frame, page, errors, requests } = await mount(t, 'mock', { source, standalone: true })
  assert.equal(await frame.evaluate(() => window.api.store.load()), null)
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  await frame.evaluate(() => window.api.store.save({ text: '独立页' }))
  await page.reload()
  assert.deepEqual(await frame.evaluate(() => window.api.store.load()), { text: '独立页' })
  await frame.evaluate(() => window.api.store.save(null))
  assert.equal(await frame.evaluate(() => window.api.store.load()), null)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('oversized UTF-8 state is rejected before sending and keeps the previous value', async (t) => {
  const { frame, page, errors } = await mount(t, 'mock', { source })
  await frame.evaluate(() => window.api.store.save({ text: '旧值' }))
  const before = await page.evaluate(() => ({ calls: window.calls.length, state: window.pluginState }))
  const outcome = await frame.evaluate(async () => {
    try {
      await window.api.store.save({ text: '中'.repeat(44000) })
      return 'saved'
    } catch (error) {
      return error.message
    }
  })
  assert.notEqual(outcome, 'saved')
  const after = await page.evaluate(() => ({ calls: window.calls.length, state: window.pluginState }))
  assert.deepEqual(after, before)
  assert.deepEqual(await frame.evaluate(() => window.api.store.load()), { text: '旧值' })
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  assert.deepEqual(errors, [])
})

test('only the explicit unsupported reply degrades to memory with persistent false', async (t) => {
  const { frame, page, errors } = await mount(t, 'mock', {
    source,
    respond: (m) =>
      m.intent === 'readPluginState' || m.intent === 'writePluginState'
        ? { ok: false, result: '不支持的操作' }
        : undefined,
  })
  assert.equal(await frame.evaluate(() => window.api.store.load()), null)
  assert.equal(await frame.evaluate(() => window.api.store.persistent), false)
  await frame.evaluate(() => window.api.store.save({ text: '本次会话' }))
  assert.deepEqual(await frame.evaluate(() => window.api.store.load()), { text: '本次会话' })
  assert.equal(await frame.evaluate(() => window.api.store.persistent), false)
  assert.equal(await page.evaluate(() => window.pluginState), null)
  assert.deepEqual(errors, [])
})

test('other read and write failures keep the reason, do not degrade and never overwrite', async (t) => {
  let mode = 'normal'
  const { frame, page, errors } = await mount(t, 'mock', {
    source,
    respond: (m) => {
      if (m.intent === 'readPluginState') {
        if (mode === 'readFail') return { ok: false, result: '读取失败' }
        if (mode === 'nearUnsupported') return { ok: false, result: '暂不支持的操作' }
        if (mode === 'malformedRead') return { ok: true, result: { bad: true } }
      }
      if (m.intent === 'writePluginState') {
        if (mode === 'writeFail') return { ok: false, result: '写入失败' }
        if (mode === 'malformedWrite') return { ok: true, result: { bad: true } }
      }
      return undefined
    },
  })
  await frame.evaluate(() => window.api.store.save({ text: '旧值' }))
  assert.equal(await page.evaluate(() => window.pluginState), JSON.stringify({ text: '旧值' }))
  mode = 'readFail'
  assert.deepEqual(
    await frame.evaluate(async () => {
      try {
        await window.api.store.load()
        return null
      } catch (error) {
        return { message: error.message, cause: error.cause }
      }
    }),
    { message: '读取失败', cause: '读取失败' },
  )
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  mode = 'nearUnsupported'
  assert.equal(
    await frame.evaluate(async () => {
      try {
        await window.api.store.load()
        return false
      } catch {
        return true
      }
    }),
    true,
  )
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  mode = 'malformedRead'
  assert.equal(
    await frame.evaluate(async () => {
      try {
        await window.api.store.load()
        return false
      } catch {
        return true
      }
    }),
    true,
  )
  assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
  for (const failed of ['writeFail', 'malformedWrite']) {
    mode = failed
    const result = await frame.evaluate(async () => {
      try {
        await window.api.store.save({ text: '不应覆盖' })
        return null
      } catch (error) {
        return { message: error.message, cause: error.cause }
      }
    })
    assert.ok(result)
    if (failed === 'writeFail') assert.equal(result.message, '写入失败')
    assert.equal(await frame.evaluate(() => window.api.store.persistent), true)
    assert.equal(await page.evaluate(() => window.pluginState), JSON.stringify({ text: '旧值' }))
  }
  mode = 'normal'
  assert.deepEqual(await frame.evaluate(() => window.api.store.load()), { text: '旧值' })
  assert.deepEqual(errors, [])
})
