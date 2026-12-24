import assert from 'node:assert/strict'
import test from 'node:test'
import { mount } from '../../../scripts/tier1/browser.mjs'
import { addPhrase, createDefaultLibrary } from '../src/model.js'

const control = (frame, name) => frame.locator('[data-' + name + ']').first()
const text = '终审前请核对。\n<svg onload=alert(1)>'

async function waitForReady(frame) {
  await frame.evaluate(async () => {
    await document.fonts.ready
    const animations = document.getAnimations()
    await Promise.all(animations.map((animation) => animation.finished.catch(() => {})))
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    )
  })
}

async function waitForList(frame) {
  await frame.locator('[data-search]').waitFor()
  await waitForReady(frame)
}

function insertCalls(page) {
  return page.evaluate(() =>
    (window.calls || []).filter((message) => message.intent === 'insertComposerText'),
  )
}

async function reopenFrame(page, frame) {
  await Promise.all([
    frame.waitForNavigation(),
    page.evaluate(() => {
      const node = document.querySelector('iframe')
      node.src = node.src
    }),
  ])
  await waitForList(frame)
  return frame
}

test('toolbar: category, search, edit, IME, keyboard and click insertion without auto send', async (t) => {
  let allow = false
  const { frame, page, requests, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
    respond: (message) => {
      if (message.intent !== 'insertComposerText') return undefined
      return { ok: allow, result: allow ? null : '当前挂点不支持该操作' }
    },
  })
  await waitForList(frame)
  const find = (name) => control(frame, name)

  assert.equal(await frame.getByRole('heading', { name: '快捷用语' }).count(), 0)
  assert.equal(await frame.locator('.qp-banner').count(), 0)

  await find('manage-categories').click()
  await find('cat-add-input').fill('送审')
  await find('cat-add').click()
  await find('categories-back').click()
  await find('new-phrase').click()
  await find('phrase-category').selectOption({ label: '送审' })
  await find('phrase-text').fill('草案')
  await find('save-phrase').click()
  const search = find('search')
  await search.fill('送审')
  await find('phrase-edit').click()
  await find('phrase-text').fill(text)
  await find('save-phrase').click()
  await search.fill('没有这条短语')
  assert.equal(await frame.locator('[data-phrase-insert]').count(), 0)
  assert.equal(await frame.locator('#qp-list').count(), 1)
  await search.fill('终审')
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  assert.deepEqual(await insertCalls(page), [])
  await search.press('ArrowDown')
  assert.ok(await find('phrase-insert').evaluate((el) => el === document.activeElement))
  await page.keyboard.press('Enter')
  await frame.locator('.qp-banner-error').waitFor()
  assert.equal((await insertCalls(page)).length, 1)

  allow = true
  await find('phrase-insert').click()
  await page.waitForFunction(
    () =>
      (window.calls || []).filter((message) => message.intent === 'insertComposerText').length === 2,
  )
  await frame.locator('.qp-banner-error').waitFor({ state: 'detached' })
  const calls = await insertCalls(page)
  assert.deepEqual(
    calls.map((message) => message.text),
    [text, text],
  )
  assert.notEqual(calls[0].requestId, calls[1].requestId)
  const allCalls = await page.evaluate(() => window.calls)
  assert.equal(allCalls.some((message) => 'pluginId' in message), false)
  assert.equal(allCalls.some((message) => message.intent === 'sendMessage'), false)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('reopened plugin restores saved phrases from host state', async (t) => {
  const { frame, page, requests, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
  })
  await waitForList(frame)
  const find = (name) => control(frame, name)
  await find('new-phrase').click()
  await find('phrase-category').selectOption({ label: '方案与审查' })
  await find('phrase-text').fill('持久化重开核对\n第二行')
  await find('save-phrase').click()
  await waitForList(frame)
  const stored = await page.evaluate(() => window.pluginState)
  assert.equal(typeof stored, 'string')
  assert.ok(JSON.parse(stored).categories.some((category) =>
    category.phrases.includes('持久化重开核对\n第二行'),
  ))

  await reopenFrame(page, frame)
  await control(frame, 'search').fill('持久化重开核对')
  assert.equal(
    await frame.locator('.qp-phrase-text').textContent(),
    '持久化重开核对\n第二行',
  )
  assert.ok(await frame.locator('[data-chip]').count() >= 4)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('write failure keeps draft, does not fake success, and retry persists', async (t) => {
  let failWrite = true
  const { frame, page, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
    respond: (message) => {
      if (message.intent === 'writePluginState' && failWrite) {
        return { ok: false, result: '写入失败' }
      }
      return undefined
    },
  })
  await waitForList(frame)
  const find = (name) => control(frame, name)
  assert.equal(await page.evaluate(() => window.pluginState), null)

  await find('new-phrase').click()
  await find('phrase-category').selectOption({ label: '方案与审查' })
  await find('phrase-text').fill('失败重试保留')
  await find('save-phrase').click()
  await frame.locator('.qp-banner-error').waitFor()
  assert.equal(await find('phrase-text').inputValue(), '失败重试保留')
  assert.equal(await page.evaluate(() => window.pluginState), null)
  assert.equal(await frame.locator('.qp-banner-neutral').count(), 0)
  assert.equal(await frame.locator('#qp-list').count(), 0)

  failWrite = false
  await find('save-phrase').click()
  await waitForList(frame)
  const stored = await page.evaluate(() => window.pluginState)
  assert.equal(typeof stored, 'string')
  assert.ok(stored.includes('失败重试保留'))
  await reopenFrame(page, frame)
  await control(frame, 'search').fill('失败重试保留')
  assert.equal(await frame.locator('.qp-phrase-text').textContent(), '失败重试保留')
  assert.deepEqual(errors, [])
})

test('explicit unsupported host degrades to memory with a neutral notice', async (t) => {
  const { frame, page, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
    respond: (message) => {
      if (message.intent === 'readPluginState' || message.intent === 'writePluginState') {
        return { ok: false, result: '不支持的操作' }
      }
      return undefined
    },
  })
  await waitForList(frame)
  const find = (name) => control(frame, name)
  await frame.locator('.qp-banner-neutral').waitFor()
  assert.equal(await frame.locator('.qp-banner-warn').count(), 0)
  assert.equal(await frame.locator('.qp-banner-error').count(), 0)

  await find('new-phrase').click()
  await find('phrase-text').fill('仅本次打开有效')
  await find('save-phrase').click()
  await waitForList(frame)
  await control(frame, 'search').fill('仅本次打开有效')
  assert.equal(await frame.locator('.qp-phrase-text').textContent(), '仅本次打开有效')
  assert.equal(await frame.locator('.qp-banner-error').count(), 0)
  await frame.locator('.qp-banner-neutral').waitFor()
  assert.equal(await page.evaluate(() => window.pluginState), null)
  assert.equal(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
  assert.deepEqual(errors, [])
})

test('read failure shows retry and never replaces stored data with defaults', async (t) => {
  let failRead = true
  const { frame, page, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
    respond: (message) => {
      if (message.intent === 'readPluginState' && failRead) {
        return { ok: false, result: '读取失败' }
      }
      return undefined
    },
  })
  await control(frame, 'load-retry').waitFor()
  assert.equal(await frame.locator('[data-search]').count(), 0)
  assert.equal(await frame.locator('.qp-phrase-text').count(), 0)
  assert.equal(await frame.locator('.qp-banner-warn').count(), 0)

  failRead = false
  await control(frame, 'load-retry').click()
  await waitForList(frame)
  assert.equal(await frame.locator('.qp-banner-error').count(), 0)
  assert.ok(await frame.locator('.qp-phrase-text').count() > 0)
  assert.deepEqual(errors, [])
})

test('narrow viewport keeps search and controls readable without clipping', async (t) => {
  const { frame, errors } = await mount(t, 'quick-phrases', { width: 320, height: 426 })
  await waitForList(frame)
  const layout = await frame.evaluate(() => {
    const search = document.querySelector('[data-search]').getBoundingClientRect()
    const newButton = document.querySelector('[data-new-phrase]').getBoundingClientRect()
    const count = document.querySelector('.qp-count').getBoundingClientRect()
    const cats = document.querySelector('.qp-cats')
    const chips = Array.from(document.querySelectorAll('.qp-chip')).map((chip) => ({
      scrollWidth: chip.scrollWidth,
      clientWidth: chip.clientWidth,
      whiteSpace: getComputedStyle(chip).whiteSpace,
    }))
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: innerWidth,
      searchWidth: search.width,
      searchRight: search.right,
      newRight: newButton.right,
      countRight: count.right,
      newInTop: Boolean(document.querySelector('.qp-top [data-new-phrase]')),
      countInTop: Boolean(document.querySelector('.qp-top .qp-count')),
      chipsScrollable: cats.scrollWidth >= cats.clientWidth,
      chips,
    }
  })
  assert.ok(layout.pageWidth <= layout.viewportWidth + 1)
  assert.ok(layout.searchWidth > 150)
  assert.ok(layout.searchRight <= layout.viewportWidth + 1)
  assert.ok(layout.newRight <= layout.viewportWidth + 1)
  assert.ok(layout.countRight <= layout.viewportWidth + 1)
  assert.equal(layout.newInTop, true)
  assert.equal(layout.countInTop, true)
  assert.equal(layout.chipsScrollable, true)
  for (const chip of layout.chips) {
    assert.equal(chip.whiteSpace, 'nowrap')
    assert.ok(chip.scrollWidth <= chip.clientWidth + 1)
  }
  assert.deepEqual(errors, [])
})

test('320x426 default categories and text stay fully visible at 2x without horizontal overflow', async (t) => {
  const { frame, errors } = await mount(t, 'quick-phrases', { width: 320, height: 426 })
  await waitForList(frame)
  const expected = ['全部', ...createDefaultLibrary().categories.map((category) => category.name)]
  const layout = await frame.evaluate(() => {
    const box = (rect) => ({
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    })
    const search = box(document.querySelector('.qp-search').getBoundingClientRect())
    const count = box(document.querySelector('.qp-count').getBoundingClientRect())
    const newButton = box(document.querySelector('[data-new-phrase]').getBoundingClientRect())
    const catsNode = document.querySelector('.qp-cats')
    const cats = box(catsNode.getBoundingClientRect())
    const catsStyle = getComputedStyle(catsNode)
    const overflowElements = []
    for (const node of document.querySelectorAll('body *')) {
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = node.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) continue
      if (rect.left < -0.5 || rect.right > innerWidth + 0.5)
        overflowElements.push(node.className || node.tagName)
    }
    const chips = Array.from(document.querySelectorAll('.qp-chip')).map((chip) => {
      const style = getComputedStyle(chip)
      const rect = box(chip.getBoundingClientRect())
      const range = document.createRange()
      range.selectNodeContents(chip)
      const textRects = Array.from(range.getClientRects()).map(box)
      return {
        text: chip.textContent.trim(),
        rect,
        textRects,
        paddingLeft: parseFloat(style.paddingLeft),
        paddingRight: parseFloat(style.paddingRight),
        whiteSpace: style.whiteSpace,
        scrollWidth: chip.scrollWidth,
        clientWidth: chip.clientWidth,
        scrollHeight: chip.scrollHeight,
        clientHeight: chip.clientHeight,
      }
    })
    return {
      dpr: devicePixelRatio,
      viewportWidth: innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      overflowElements,
      search,
      count,
      newButton,
      cats: {
        ...cats,
        scrollWidth: catsNode.scrollWidth,
        clientWidth: catsNode.clientWidth,
        scrollHeight: catsNode.scrollHeight,
        clientHeight: catsNode.clientHeight,
        overflowX: catsStyle.overflowX,
        overflowY: catsStyle.overflowY,
      },
      chips,
    }
  })
  assert.equal(layout.dpr, 2)
  assert.ok(layout.documentScrollWidth <= layout.viewportWidth + 1)
  assert.ok(layout.bodyScrollWidth <= layout.viewportWidth + 1)
  assert.deepEqual(layout.overflowElements, [])
  assert.ok(layout.cats.scrollWidth <= layout.cats.clientWidth + 1)
  assert.equal(layout.cats.overflowX, 'hidden')
  assert.equal(layout.cats.overflowY, 'auto')

  const centers = [layout.search, layout.count, layout.newButton].map(
    (rect) => (rect.top + rect.bottom) / 2,
  )
  assert.ok(Math.max(...centers) - Math.min(...centers) <= 2)
  assert.ok(layout.search.left >= 0)
  assert.ok(layout.search.right <= layout.count.left + 0.5)
  assert.ok(layout.count.right <= layout.newButton.left + 0.5)
  assert.ok(layout.newButton.right <= layout.viewportWidth + 0.5)
  assert.ok(
    layout.cats.top >=
      Math.max(layout.search.bottom, layout.count.bottom, layout.newButton.bottom) - 0.5,
  )
  assert.ok(layout.cats.left >= 0 && layout.cats.right <= layout.viewportWidth + 0.5)

  assert.deepEqual(layout.chips.map((chip) => chip.text), expected)
  for (const chip of layout.chips) {
    assert.ok(chip.rect.left >= layout.cats.left - 0.5)
    assert.ok(chip.rect.right <= layout.cats.right + 0.5)
    assert.ok(chip.rect.top >= layout.cats.top - 0.5)
    assert.ok(chip.rect.bottom <= layout.cats.bottom + 0.5)
    assert.ok(chip.rect.left >= -0.5 && chip.rect.right <= layout.viewportWidth + 0.5)
    assert.equal(chip.whiteSpace, 'nowrap')
    assert.ok(chip.scrollWidth <= chip.clientWidth + 1)
    assert.ok(chip.scrollHeight <= chip.clientHeight + 1)
    assert.ok(chip.textRects.length > 0)
    const contentLeft = chip.rect.left + chip.paddingLeft
    const contentRight = chip.rect.right - chip.paddingRight
    for (const textRect of chip.textRects) {
      assert.ok(textRect.left >= contentLeft - 0.5)
      assert.ok(textRect.right <= contentRight + 0.5)
      assert.ok(textRect.top >= chip.rect.top - 0.5)
      assert.ok(textRect.bottom <= chip.rect.bottom + 0.5)
    }
  }
  assert.deepEqual(errors, [])
})

test('custom long and numerous categories keep title, ellipsis, wrapping and vertical scroll', async (t) => {
  const longName = '这是一个非常长的自定义分类名称用于验证截断表现'
  const categories = [
    { name: longName, phrases: ['示例短语'] },
    ...Array.from({ length: 14 }, (_, index) => ({ name: `自定义${index + 1}`, phrases: [] })),
  ]
  const stored = JSON.stringify({ version: 1, categories })
  const { frame, errors } = await mount(t, 'quick-phrases', {
    width: 320,
    height: 426,
    respond: (message) =>
      message.intent === 'readPluginState'
        ? { ok: true, result: { value: stored } }
        : undefined,
  })
  await waitForList(frame)
  const layout = await frame.evaluate(() => {
    const cats = document.querySelector('.qp-cats')
    const chip = document.querySelectorAll('.qp-chip')[1]
    return {
      viewportWidth: innerWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      overflowY: getComputedStyle(cats).overflowY,
      scrollHeight: cats.scrollHeight,
      clientHeight: cats.clientHeight,
      rows: new Set(
        Array.from(document.querySelectorAll('.qp-chip')).map((node) =>
          Math.round(node.getBoundingClientRect().top),
        ),
      ).size,
      longText: chip.textContent,
      longTitle: chip.getAttribute('title'),
      longScrollWidth: chip.scrollWidth,
      longClientWidth: chip.clientWidth,
      textOverflow: getComputedStyle(chip).textOverflow,
    }
  })
  assert.ok(layout.documentScrollWidth <= layout.viewportWidth + 1)
  assert.equal(layout.overflowY, 'auto')
  assert.ok(layout.rows > 1)
  assert.ok(layout.scrollHeight > layout.clientHeight)
  assert.equal(layout.longText, longName)
  assert.equal(layout.longTitle, longName)
  assert.equal(layout.textOverflow, 'ellipsis')
  assert.ok(layout.longScrollWidth > layout.longClientWidth)
  assert.deepEqual(errors, [])
})

test('independent JSON backup, invalid import rollback, local reload and file import', async (t) => {
  const { frame, page, requests, errors } = await mount(t, 'quick-phrases', { standalone: true })
  await waitForList(frame)
  const find = (name) => control(frame, name)
  await frame.evaluate(() => {
    window.__browserCopies = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.__browserCopies.push(value)
        },
      },
    })
  })
  await find('open-backup').click()
  const before = await find('export-text').inputValue()
  await frame.getByRole('button', { name: '复制', exact: true }).click()
  await frame.waitForFunction(() => (window.__browserCopies || []).length > 0)
  const copied = await frame.evaluate(() => window.__browserCopies)
  assert.equal(copied[copied.length - 1], before)
  await find('import-text').fill('{')
  await find('import-action').click()
  assert.equal(await find('export-text').inputValue(), before)
  assert.equal(await find('import-text').inputValue(), '{')
  const config = JSON.parse(before)
  config.categories = [{ name: '核对', phrases: [text] }]
  await find('import-file').setInputFiles({
    name: 'example.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(config)),
  })
  await frame.getByText(/已读取「example/).waitFor()
  await find('import-action').click()
  await frame.getByText(/导入完成/).waitFor()
  const downloaded = page.waitForEvent('download')
  await frame.getByText('下载 JSON').click()
  const file = await downloaded
  assert.equal(file.suggestedFilename(), 'quick-phrases.json')
  const chunks = []
  for await (const chunk of await file.createReadStream()) chunks.push(chunk)
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)), JSON.parse(await find('export-text').inputValue()))
  await page.reload()
  await waitForList(frame)
  await find('search').fill('终审')
  assert.equal(await frame.locator('.qp-phrase-text').textContent(), text)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('host copy sends the complete export JSON and waits for host confirmation', async (t) => {
  let markRequested
  const requested = new Promise((resolve) => {
    markRequested = resolve
  })
  let finishCopy
  const hostReply = new Promise((resolve) => {
    finishCopy = resolve
  })
  const { frame, page, requests, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
    respond: (message) => {
      if (message.intent !== 'copyText') return undefined
      markRequested()
      return hostReply
    },
  })
  await waitForList(frame)
  await frame.evaluate(() => {
    window.__browserCopies = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.__browserCopies.push(value)
        },
      },
    })
  })
  const find = (name) => control(frame, name)
  await find('open-backup').click()
  const full = await find('export-text').inputValue()
  assert.ok(JSON.parse(full).categories.length > 0)
  await frame.getByRole('button', { name: '复制', exact: true }).click()
  await requested
  await page.waitForFunction(() =>
    (window.calls || []).some((message) => message.intent === 'copyText'),
  )
  assert.equal((await find('copy-status').textContent()).trim(), '')
  finishCopy({ ok: true, result: null })
  await frame.waitForFunction(() =>
    Boolean(document.querySelector('[data-copy-status]')?.textContent.trim()),
  )
  const calls = await page.evaluate(() =>
    (window.calls || []).filter((message) => message.intent === 'copyText'),
  )
  const call = calls[calls.length - 1]
  assert.equal(call.text, full)
  assert.equal('pluginId' in call, false)
  assert.equal(typeof call.requestId, 'string')
  const status = (await find('copy-status').textContent()).trim()
  assert.ok(status.length > 0)
  assert.doesNotMatch(status, /手动复制|无法/)
  assert.deepEqual(await frame.evaluate(() => window.__browserCopies), [])
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('copy falls back only for unsupported hosts and never bypasses an explicit rejection', async (t) => {
  let replyMode = 'unsupported'
  const { frame, page, requests, errors } = await mount(t, 'quick-phrases', {
    width: 420,
    height: 426,
    respond: (message) => {
      if (message.intent !== 'copyText') return undefined
      if (replyMode === 'unsupported') return { ok: false, result: '不支持的操作' }
      if (replyMode === 'reject') return { ok: false, result: '当前挂点不支持该操作' }
      return undefined
    },
  })
  await waitForList(frame)
  await frame.evaluate(() => {
    window.__browserCopies = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.__browserCopies.push(value)
        },
      },
    })
  })
  const find = (name) => control(frame, name)
  await find('open-backup').click()
  const full = await find('export-text').inputValue()
  const copyButton = frame.getByRole('button', { name: '复制', exact: true })

  await copyButton.click()
  await frame.waitForFunction(() => (window.__browserCopies || []).length > 0)
  assert.deepEqual(await frame.evaluate(() => window.__browserCopies), [full])
  await frame.waitForFunction(() =>
    Boolean(document.querySelector('[data-copy-status]')?.textContent.trim()),
  )
  const fallbackStatus = (await find('copy-status').textContent()).trim()
  assert.doesNotMatch(fallbackStatus, /手动复制|无法/)

  replyMode = 'reject'
  await frame.evaluate(() => {
    window.__browserCopies = []
  })
  await copyButton.click()
  await frame.waitForFunction(() => {
    const area = document.querySelector('[data-export-text]')
    return (
      area &&
      document.activeElement === area &&
      area.selectionStart === 0 &&
      area.selectionEnd === area.value.length
    )
  })
  await frame.waitForFunction((previous) => {
    const status = document.querySelector('[data-copy-status]')?.textContent.trim()
    return Boolean(status) && status !== previous
  }, fallbackStatus)
  assert.deepEqual(await frame.evaluate(() => window.__browserCopies), [])
  const rejectStatus = (await find('copy-status').textContent()).trim()
  assert.ok(rejectStatus.length > 0)

  replyMode = 'unsupported'
  await frame.evaluate(() => {
    const area = document.querySelector('[data-export-text]')
    area.focus()
    area.setSelectionRange(0, 0)
    area.blur()
    window.__browserCopies = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  })
  await copyButton.click()
  await frame.waitForFunction(() => {
    const area = document.querySelector('[data-export-text]')
    return (
      area &&
      document.activeElement === area &&
      area.selectionStart === 0 &&
      area.selectionEnd === area.value.length
    )
  })
  await frame.waitForFunction((previous) => {
    const status = document.querySelector('[data-copy-status]')?.textContent.trim()
    return Boolean(status) && status !== previous
  }, rejectStatus)
  assert.deepEqual(await frame.evaluate(() => window.__browserCopies), [])
  const manualStatus = (await find('copy-status').textContent()).trim()
  assert.ok(manualStatus.length > 0)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
})

test('toolbar rejects text longer than the host UTF-16 limit', () => {
  const lib = createDefaultLibrary()
  assert.throws(() => addPhrase(lib, lib.categories[0].id, '😀'.repeat(4001)), /8000/)
})
