import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { strToU8, zipSync, unzipSync, strFromU8 } from 'fflate'
import { unpack, withDocument } from '../src/zip.js'
import { sample, withOffice } from './harness.js'

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const doc =
  '<w:document xmlns:w="' + ns + '"><w:body><w:p><w:r><w:t>周报</w:t></w:r></w:p></w:body></w:document>'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function waitForRendered(frame) {
  await frame.evaluate(async () => {
    await document.fonts.ready
    document.querySelector('.docx-app').getBoundingClientRect()
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {})))
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

test('tracked export rechecks source bytes, needs a work receipt and never takes a path', async (t) => {
  const file = sample({ 'word/document.xml': doc }, 'docx')
  const frame = await withOffice(t, {}, 'docx', { file })
  const page = frame.page()
  await waitForRendered(frame)
  await frame
    .locator('.docx-page-body .docx-text')
    .first()
    .evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el.firstChild)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
  await frame.locator('.docx-input').fill('月报')
  await frame.getByRole('button', { name: '改写所选', exact: true }).click()
  const button = frame.getByRole('button', { name: '导出修订副本', exact: true })
  await page.evaluate(() => (window.sourceFile.bytes = 'AQID'))
  await button.click()
  await frame.getByText(/原件已变化/).waitFor()
  assert.deepEqual(await page.evaluate(() => window.calls.map((c) => c.intent)), [
    'readScopedContext',
    'readScopedContext',
  ])
  await page.evaluate((file) => {
    window.sourceFile = file
    window.workReply = { ok: true, result: {} }
  }, file)
  await button.click()
  await frame.getByText(/没有收到作品编号/).waitFor()
  assert.ok(await button.isEnabled())
  const info = await page.evaluate(() => {
    const msg = window.calls.at(-1)
    return { keys: Object.keys(msg).sort(), hash: msg.sha256, intent: msg.intent }
  })
  assert.deepEqual(info, {
    keys: ['bytes', 'intent', 'requestId', 'sha256'],
    hash: file.sha256,
    intent: 'openWork',
  })
})

test('DOCX copy leaves source SHA and every other part unchanged, including stored binary parts', async () => {
  const source = zipSync({
    'word/document.xml': strToU8(doc),
    'word/media/image1.png': [new Uint8Array([137, 80, 78, 71]), { level: 0 }],
    'word/comments.xml': strToU8('<w:comments xmlns:w="' + ns + '"/>'),
  })
  const before = sha(source)
  const entries = await unpack(source)
  const next = doc.replace('周报', '月报')
  const out = await withDocument(entries, next)
  assert.equal(sha(source), before)
  assert.notEqual(sha(out), before)
  assert.equal(strFromU8(unzipSync(out)['word/document.xml']), next)
  assert.equal(strFromU8(unzipSync(source)['word/document.xml']), doc)
  for (const [name, part] of await unpack(out)) {
    if (name !== 'word/document.xml') assert.deepEqual(part.data, entries.get(name).data)
  }
})

test('ZIP validates path, CRC, declared size and actual deflate output', async () => {
  await assert.rejects(unpack(zipSync({ '../a': strToU8('x') })))
  const bytes = zipSync({ a: strToU8('abcdef'.repeat(500)) })
  const center = bytes.length - 22 - 47
  for (const [offset, value] of [
    [16, 13],
    [24, 32 * 1024 * 1024],
    [24, 10],
  ]) {
    const bad = bytes.slice()
    new DataView(bad.buffer).setUint32(center + offset, value, true)
    await assert.rejects(unpack(bad))
  }
})

test('host source digest mismatch refuses to render, no work or network writes', async (t) => {
  const file = sample({ 'word/document.xml': doc }, 'docx')
  file.sha256 = '0'.repeat(64)
  const frame = await withOffice(t, {}, 'docx', { file })
  assert.match(await frame.locator('[role=alert]').innerText(), /摘要/)
  assert.deepEqual(await frame.page().evaluate(() => window.calls.map((c) => c.intent)), [
    'readScopedContext',
  ])
})

test('DTD and active parts fail closed inside the content provider', async (t) => {
  for (const entries of [
    { 'word/document.xml': doc, 'word/vbaProject.bin': 'macro' },
    { 'word/document.xml': doc, 'word/embeddings/oleObject1.bin': 'object' },
    { 'word/document.xml': '<!DOCTYPE sample [<!ENTITY a SYSTEM "https://invalid/">]>' + doc },
  ]) {
    const frame = await withOffice(t, entries, 'docx')
    assert.match(await frame.locator('[role=alert]').innerText(), /宏|外部声明/)
    assert.equal(await frame.page().evaluate(() => window.exportedBase64), null)
  }
})
