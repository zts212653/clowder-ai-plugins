import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withOffice } from './harness.js'

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'

function esc(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function workbookXml(sheets, options = {}) {
  const tags = sheets.map((sheet, index) =>
    `<sheet name="${esc(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')
  return `<workbook xmlns="${NS}" xmlns:r="${REL}">` +
    (options.date1904 ? '<workbookPr date1904="1"/>' : '') +
    `<sheets>${tags}</sheets></workbook>`
}

function workbookRels(sheetCount, extra = []) {
  const items = []
  for (let i = 1; i <= sheetCount; i++) {
    items.push(`<Relationship Id="rId${i}" Type="${REL}/worksheet" Target="worksheets/sheet${i}.xml"/>`)
  }
  for (const item of extra) {
    items.push(`<Relationship Id="${item.id}" Type="${REL}/${item.type}" Target="${item.target}"/>`)
  }
  return `<Relationships xmlns="${PKG_REL}">${items.join('')}</Relationships>`
}

function worksheet(rows) {
  return `<worksheet xmlns="${NS}"><sheetData>${rows}</sheetData></worksheet>`
}

function row(index, cells) {
  return `<row r="${index}">${cells}</row>`
}

function inlineCell(ref, text, attrs = '') {
  return `<c r="${ref}" t="inlineStr"${attrs ? ' ' + attrs : ''}><is><t>${esc(text)}</t></is></c>`
}

function sharedCell(ref, index) {
  return `<c r="${ref}" t="s"><v>${index}</v></c>`
}

function numberCell(ref, value, style = '') {
  return `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${value}</v></c>`
}

function cellLocator(frame, rowNumber, colNumber) {
  return frame.locator(`button.xlsx-cell[data-row="${rowNumber}"][data-col="${colNumber}"]`)
}

function sharedStrings(items) {
  return `<sst xmlns="${NS}" count="${items.length}" uniqueCount="${items.length}">${items.join('')}</sst>`
}

test('xlsx · 多 Sheet、共享/内联字符串、公式缓存、日期与交互', async t => {
  const longText = '这是一段用于检查长文本换行和完整值查看的单元格内容，保持只读并通过详情面板完整显示。'
  const entries = {
    'xl/workbook.xml': workbookXml([{ name: '总览' }, { name: '空表' }]),
    'xl/_rels/workbook.xml.rels': workbookRels(2, [
      { id: 'rId3', type: 'sharedStrings', target: 'sharedStrings.xml' },
      { id: 'rId4', type: 'styles', target: 'styles.xml' },
    ]),
    'xl/sharedStrings.xml': sharedStrings([
      '<si><t>项目</t></si>',
      '<si><t>金额</t></si>',
      '<si><r><t>备注</t></r><r><t>文本</t></r><rPh sb="0" eb="1"><t>phonetic</t></rPh></si>',
    ]),
    'xl/styles.xml': `<styleSheet xmlns="${NS}">` +
      '<numFmts count="3">' +
      '<numFmt numFmtId="164" formatCode="#,##0.00"/>' +
      '<numFmt numFmtId="165" formatCode="yyyy-mm-dd"/>' +
      '<numFmt numFmtId="166" formatCode="0%"/>' +
      '</numFmts>' +
      '<cellXfs count="4">' +
      '<xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/>' +
      '</cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': worksheet(
      row(1, sharedCell('A1', 0) + sharedCell('B1', 1) +
        inlineCell('C1', '日期') + inlineCell('D1', '公式') + inlineCell('E1', '布尔') + inlineCell('F1', '错误')) +
      row(2, inlineCell('A2', '线下门店') + numberCell('B2', 1234.5, 1) + numberCell('C2', 45292, 2) +
        '<c r="D2"><f>SUM(B2,1)</f><v>1235.5</v></c>' +
        '<c r="E2" t="b"><v>1</v></c>' +
        '<c r="F2" t="e"><v>#DIV/0!</v></c>') +
      row(3, sharedCell('A3', 2) + numberCell('B3', 0.25, 3)) +
      row(5, '<c r="A5" t="str"><f>"a"&amp;"b"</f><v>ab</v></c>' + inlineCell('C5', longText)),
    ),
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${NS}"><sheetData/></worksheet>`,
  }
  const frame = await withOffice(t, entries, 'xlsx')
  const tabs = frame.locator('[role="tab"]')
  assert.equal(await tabs.count(), 2)
  assert.equal(await tabs.nth(0).textContent(), '总览')
  assert.equal(await tabs.nth(0).getAttribute('aria-selected'), 'true')
  assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'false')

  assert.equal(await cellLocator(frame, 1, 1).textContent(), '项目')
  assert.equal(await cellLocator(frame, 2, 2).textContent(), '1,234.50')
  assert.equal(await cellLocator(frame, 2, 3).textContent(), '2024-01-01')
  assert.equal(await cellLocator(frame, 2, 4).textContent(), '1235.5')
  assert.equal(await cellLocator(frame, 2, 5).textContent(), 'TRUE')
  assert.equal(await cellLocator(frame, 2, 6).textContent(), '#DIV/0!')
  assert.equal(await cellLocator(frame, 3, 1).textContent(), '备注文本')
  assert.equal(await cellLocator(frame, 3, 2).textContent(), '25%')
  assert.equal(await cellLocator(frame, 5, 1).textContent(), 'ab')
  assert.equal(await cellLocator(frame, 5, 3).textContent(), longText)
  assert.equal(await frame.locator('th.xlsx-colhead[data-col="3"]').textContent(), 'C')
  assert.equal(await frame.locator('th.xlsx-rowhead[data-row="4"]').count(), 1)
  const bodyText = await frame.locator('#viewer').innerText()
  assert.ok(!bodyText.includes('SUM('))
  assert.ok(!bodyText.includes('phonetic'))
  assert.equal(await frame.locator('#viewer a, #viewer img').count(), 0)

  await cellLocator(frame, 2, 3).click()
  assert.equal(await frame.locator('.xlsx-address').textContent(), 'C2')
  assert.equal(await frame.locator('.xlsx-value').textContent(), '2024-01-01')
  assert.ok((await frame.locator('.xlsx-inspector').innerText()).includes('日期'))

  await cellLocator(frame, 2, 4).click()
  assert.equal(await frame.locator('.xlsx-address').textContent(), 'D2')
  assert.equal(await frame.locator('.xlsx-value').textContent(), '1235.5')
  assert.ok((await frame.locator('.xlsx-inspector').innerText()).includes('公式缓存'))
  assert.ok((await frame.locator('.xlsx-inspector').innerText()).includes('不执行公式'))

  await frame.page().keyboard.press('ArrowRight')
  assert.equal(await frame.locator('.xlsx-address').textContent(), 'E2')
  assert.equal(await frame.locator('.xlsx-value').textContent(), 'TRUE')
  await frame.page().keyboard.press('ArrowDown')
  assert.equal(await frame.locator('.xlsx-address').textContent(), 'E3')
  assert.equal(await frame.locator('.xlsx-value').textContent(), '（空单元格）')

  await cellLocator(frame, 5, 3).click()
  assert.equal(await frame.locator('.xlsx-value').textContent(), longText)

  const search = frame.locator('.xlsx-search-input')
  await search.fill('备注')
  assert.deepEqual(await frame.locator('th.xlsx-rowhead').allTextContents(), ['3'])
  assert.equal(await cellLocator(frame, 1, 1).count(), 0)
  assert.equal(await frame.locator('.xlsx-cell mark').count(), 1)
  assert.equal(await frame.locator('.xlsx-cell mark').textContent(), '备注')
  assert.ok((await frame.locator('.xlsx-pager-status').innerText()).includes('匹配 1 行'))
  await frame.locator('.xlsx-search-clear').click()
  assert.equal(await search.inputValue(), '')
  assert.equal(await cellLocator(frame, 1, 1).count(), 1)

  await search.fill('不存在')
  assert.equal(await frame.locator('.xlsx-state-title').textContent(), '没有匹配“不存在”的单元格')
  await frame.locator('.xlsx-state .btn').click()
  assert.equal(await search.inputValue(), '')
  assert.equal(await cellLocator(frame, 1, 1).count(), 1)

  await tabs.nth(1).click()
  assert.equal(await frame.locator('.xlsx-state-title').textContent(), '此工作表为空')
  await tabs.nth(0).click()
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '项目')

  await tabs.nth(0).focus()
  await frame.page().keyboard.press('ArrowRight')
  assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true')
  await frame.page().keyboard.press('ArrowLeft')
  assert.equal(await tabs.nth(0).getAttribute('aria-selected'), 'true')
})

test('xlsx · 大表分页、跨页搜索和条件恢复', async t => {
  let rows = ''
  for (let i = 1; i <= 60; i++) {
    rows += row(i, inlineCell('A' + i, `第 ${i} 行`) + numberCell('B' + i, i) + inlineCell('C' + i, `分类 ${i % 3}`))
  }
  const entries = {
    'xl/workbook.xml': workbookXml([{ name: '大表' }, { name: '另一表' }]),
    'xl/_rels/workbook.xml.rels': workbookRels(2),
    'xl/worksheets/sheet1.xml': worksheet(rows),
    'xl/worksheets/sheet2.xml': worksheet(row(1, inlineCell('A1', '另一张表'))),
  }
  const frame = await withOffice(t, entries, 'xlsx')
  const prev = frame.getByRole('button', { name: '上一页' })
  const next = frame.getByRole('button', { name: '下一页' })
  const status = frame.locator('.xlsx-pager-status')
  const search = frame.locator('.xlsx-search-input')

  assert.equal(await frame.locator('th.xlsx-rowhead').first().textContent(), '1')
  assert.equal(await cellLocator(frame, 26, 1).count(), 0)
  assert.equal(await prev.isDisabled(), true)
  assert.equal(await next.isDisabled(), false)
  assert.ok((await status.innerText()).includes('第 1–25 行'))
  assert.ok((await status.innerText()).includes('共 60 行'))
  assert.ok((await status.innerText()).includes('第 1/3 页'))

  await next.click()
  assert.equal(await cellLocator(frame, 1, 1).count(), 0)
  assert.equal(await cellLocator(frame, 26, 1).textContent(), '第 26 行')
  assert.equal(await prev.isDisabled(), false)
  assert.ok((await status.innerText()).includes('第 26–50 行'))
  assert.ok((await status.innerText()).includes('第 2/3 页'))

  await next.click()
  assert.equal(await cellLocator(frame, 51, 1).textContent(), '第 51 行')
  assert.equal(await cellLocator(frame, 60, 1).textContent(), '第 60 行')
  assert.equal(await next.isDisabled(), true)
  assert.equal(await prev.isDisabled(), false)
  assert.ok((await status.innerText()).includes('第 51–60 行'))

  await search.fill('第 55 行')
  assert.equal(await cellLocator(frame, 55, 1).textContent(), '第 55 行')
  assert.equal(await cellLocator(frame, 1, 1).count(), 0)
  assert.equal(await frame.locator('.xlsx-cell mark').textContent(), '第 55 行')
  assert.ok((await status.innerText()).includes('匹配 1 行'))
  assert.ok(!(await status.innerText()).includes('第 2/3 页'))

  await frame.locator('.xlsx-search-clear').click()
  assert.equal(await search.inputValue(), '')
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '第 1 行')
  assert.ok((await status.innerText()).includes('第 1–25 行'))
  assert.ok((await status.innerText()).includes('共 60 行'))

  await search.fill('分类')
  assert.ok((await status.innerText()).includes('匹配 60 行'))
  assert.ok((await status.innerText()).includes('60 个单元格'))
  await search.press('Escape')
  assert.equal(await search.inputValue(), '')
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '第 1 行')

  await frame.locator('[role="tab"]').nth(1).click()
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '另一张表')
  assert.equal(await search.inputValue(), '')
  await frame.locator('[role="tab"]').nth(0).click()
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '第 1 行')
})

test('xlsx · 稀疏引用、恶意坐标、注入文本与缺失工作表', async t => {
  const entries = {
    'xl/workbook.xml': workbookXml([
      { name: '稀疏' }, { name: '边界' }, { name: '注入' }, { name: '缺失' },
    ]),
    'xl/_rels/workbook.xml.rels': workbookRels(3),
    'xl/worksheets/sheet1.xml': worksheet(
      row(1, numberCell('A1', 1)) + row(3, inlineCell('C3', '稀疏值')),
    ),
    'xl/worksheets/sheet2.xml': worksheet(
      row(1, inlineCell('A1', '起点') + '<c r="ZZZZ999999999"><v>999</v></c>') +
      row(1048576, inlineCell('XFD1048576', '远')) +
      '<row r="999999999"><c r="B2"><v>5</v></c></row>',
    ),
    'xl/worksheets/sheet3.xml': worksheet(
      row(1, inlineCell('A1', '<img src=x onerror=alert(1)>') +
        inlineCell('B1', 'javascript:alert(1)') +
        '<c r="C1" t="str"><f>WEBSERVICE("http://example.invalid")</f><v>缓存文本</v></c>'),
    ),
  }
  const frame = await withOffice(t, entries, 'xlsx')
  const tabs = frame.locator('[role="tab"]')
  const search = frame.locator('.xlsx-search-input')

  assert.deepEqual(await frame.locator('th.xlsx-colhead').allTextContents(), ['A', 'B', 'C'])
  assert.deepEqual(await frame.locator('th.xlsx-rowhead').allTextContents(), ['1', '2', '3'])
  assert.equal(await cellLocator(frame, 3, 3).textContent(), '稀疏值')
  await cellLocator(frame, 3, 3).click()
  assert.equal(await frame.locator('.xlsx-address').textContent(), 'C3')
  assert.equal(await frame.locator('.xlsx-value').textContent(), '稀疏值')

  await tabs.nth(1).click()
  assert.deepEqual(await frame.locator('th.xlsx-colhead').allTextContents(), ['A', 'XFD'])
  assert.deepEqual(await frame.locator('th.xlsx-rowhead').allTextContents(), ['1', '1048576'])
  assert.equal(await frame.locator('button.xlsx-cell').count(), 4)
  assert.equal(await cellLocator(frame, 1048576, 16384).textContent(), '远')
  await cellLocator(frame, 1048576, 16384).click()
  assert.equal(await frame.locator('.xlsx-address').textContent(), 'XFD1048576')
  assert.equal(await frame.locator('.xlsx-value').textContent(), '远')
  assert.ok(!(await frame.locator('#viewer').innerText()).includes('忽略'))
  assert.ok(!(await frame.locator('#viewer').innerText()).includes('999999999'))

  await tabs.nth(2).click()
  assert.ok((await frame.locator('#viewer').innerText()).includes('<img src=x onerror=alert(1)>'))
  assert.ok((await frame.locator('#viewer').innerText()).includes('javascript:alert(1)'))
  assert.equal(await cellLocator(frame, 1, 3).textContent(), '缓存文本')
  assert.equal(await frame.locator('#viewer img, #viewer a, #viewer script').count(), 0)
  assert.ok(!(await frame.locator('#viewer').innerText()).includes('WEBSERVICE'))

  await tabs.nth(3).click()
  assert.equal(await frame.locator('.xlsx-state-title').textContent(), '无法读取工作表')
  assert.ok((await frame.locator('.xlsx-state-text').innerText()).includes('缺失'))
  assert.equal(await search.isDisabled(), true)
  assert.equal(await frame.locator('.xlsx-inspector').isHidden(), true)
  await tabs.nth(0).click()
  assert.equal(await search.isDisabled(), false)
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '1')
})

test('xlsx · 1904 日期系统与数字格式', async t => {
  const entries = {
    'xl/workbook.xml': workbookXml([{ name: '格式' }], { date1904: true }),
    'xl/_rels/workbook.xml.rels': workbookRels(1, [
      { id: 'rId2', type: 'styles', target: 'styles.xml' },
    ]),
    'xl/styles.xml': `<styleSheet xmlns="${NS}">` +
      '<numFmts count="3">' +
      '<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>' +
      '<numFmt numFmtId="165" formatCode="#,##0.00;(#,##0.00)"/>' +
      '<numFmt numFmtId="166" formatCode="0.0%"/>' +
      '</numFmts>' +
      '<cellXfs count="8">' +
      '<xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/><xf numFmtId="11"/>' +
      '<xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="20"/><xf numFmtId="46"/>' +
      '</cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': worksheet(row(1,
      numberCell('A1', 0, 1) + numberCell('B1', 0, 2) + numberCell('C1', 12345, 3) +
      numberCell('D1', -1234.5, 4) + numberCell('E1', 0.256, 5) +
      numberCell('F1', 0.5, 6) + numberCell('G1', 1.5, 7),
    )),
  }
  const frame = await withOffice(t, entries, 'xlsx')
  assert.equal(await cellLocator(frame, 1, 1).textContent(), '1904-01-01')
  assert.equal(await cellLocator(frame, 1, 2).textContent(), '1/1/04')
  assert.equal(await cellLocator(frame, 1, 3).textContent(), '1.23E+04')
  assert.equal(await cellLocator(frame, 1, 4).textContent(), '(1,234.50)')
  assert.equal(await cellLocator(frame, 1, 5).textContent(), '25.6%')
  assert.equal(await cellLocator(frame, 1, 6).textContent(), '12:00')
  assert.equal(await cellLocator(frame, 1, 7).textContent(), '36:00:00')
  await cellLocator(frame, 1, 1).click()
  assert.ok((await frame.locator('.xlsx-inspector').innerText()).includes('日期'))
})
