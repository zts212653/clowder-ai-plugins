import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { unzipSync, strFromU8 } from 'fflate'
import { withOffice } from './harness.js'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const tag = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([length, tag, data, crc])
}

function onePixelPng() {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1, 0)
  header.writeUInt32BE(1, 4)
  header[8] = 8
  header[9] = 2
  const pixels = deflateSync(Buffer.from([0, 255, 80, 40]))
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', pixels),
    pngChunk('IEND', Buffer.alloc(0)),
  ]))
}

function rels(extra = '') {
  const base = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rIdStyles" Type="${base}styles" Target="styles.xml"/>` +
    `<Relationship Id="rIdNumbering" Type="${base}numbering" Target="numbering.xml"/>` +
    `<Relationship Id="rIdComments" Type="${base}comments" Target="comments.xml"/>` +
    `<Relationship Id="rIdHeader1" Type="${base}header" Target="header1.xml"/>` +
    `<Relationship Id="rIdFooter1" Type="${base}footer" Target="footer1.xml"/>` +
    `<Relationship Id="rIdImage1" Type="${base}image" Target="media/image1.png"/>` +
    extra + `</Relationships>`
}

function documentXml(body) {
  return `<w:document xmlns:w="${W}" xmlns:r="${R}" ` +
    `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ` +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}</w:body></w:document>`
}

function richEntries() {
  const styles = `<w:styles xmlns:w="${W}">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:eastAsia="Noto Sans SC"/>` +
    `<w:sz w:val="22"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:outlineLvl w:val="0"/><w:spacing w:before="240" w:after="120"/></w:pPr>` +
    `<w:rPr><w:b/><w:color w:val="2F5496"/><w:sz w:val="32"/></w:rPr></w:style></w:styles>`
  const numbering = `<w:numbering xmlns:w="${W}">` +
    `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/>` +
    `<w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>` +
    `<w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>` +
    `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
    `<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`
  const comments = `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="陈岚" w:initials="CL" w:date="2024-06-02T09:30:00Z">` +
    `<w:p><w:r><w:t>请补充复核人意见。</w:t></w:r></w:p></w:comment></w:comments>`
  const header = `<w:hdr xmlns:w="${W}"><w:p><w:r><w:t>季度复盘 · 内部资料</w:t></w:r></w:p></w:hdr>`
  const footer = `<w:ftr xmlns:w="${W}"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t xml:space="preserve">第 </w:t></w:r>` +
    `<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> 页 / 共 </w:t></w:r>` +
    `<w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> 页</w:t></w:r></w:p></w:ftr>`
  const longToken = 'LongUnbrokenToken' + 'x'.repeat(160)
  const image = `<w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/>` +
    `<wp:docPr id="1" name="Logo" descr="方形标志"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>` +
    `<pic:nvPicPr><pic:cNvPr id="0" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="rIdImage1"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>` +
    `</wp:inline></w:drawing>`
  const body =
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度复盘</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t xml:space="preserve">这是 </w:t></w:r>` +
    `<w:r><w:rPr><w:b/><w:color w:val="C00000"/></w:rPr><w:t>加粗强调</w:t></w:r>` +
    `<w:r><w:rPr><w:i/></w:rPr><w:t>斜体</w:t></w:r>` +
    `<w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/><w:sz w:val="20"/></w:rPr><w:t>代码片段</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>链接：</w:t></w:r><w:hyperlink r:id="rIdExt"><w:r><w:rPr><w:u w:val="single"/><w:color w:val="0563C1"/></w:rPr>` +
    `<w:t>外部链接文本</w:t></w:r></w:hyperlink></w:p>` +
    `<w:p><w:commentRangeStart w:id="0"/><w:r><w:rPr><w:b/></w:rPr><w:t>需要复核的结论</w:t></w:r>` +
    `<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第一项</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第二项</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>步骤一</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>步骤二</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>状态：</w:t></w:r>` +
    `<w:ins w:id="10" w:author="审稿人" w:date="2024-05-01T08:00:00Z"><w:r><w:t>已通过</w:t></w:r></w:ins>` +
    `<w:del w:id="11" w:author="审稿人" w:date="2024-05-01T08:00:00Z"><w:r><w:delText>旧结论</w:delText></w:r></w:del></w:p>` +
    `<w:p><w:r><w:t>${longToken}</w:t></w:r></w:p>` +
    `<w:tbl><w:tblPr><w:tblW w:type="pct" w:w="5000"/><w:tblBorders>` +
    `<w:top w:val="single" w:sz="8" w:space="0" w:color="808080"/>` +
    `<w:left w:val="single" w:sz="8" w:space="0" w:color="808080"/>` +
    `<w:bottom w:val="single" w:sz="8" w:space="0" w:color="808080"/>` +
    `<w:right w:val="single" w:sz="8" w:space="0" w:color="808080"/>` +
    `<w:insideH w:val="single" w:sz="8" w:space="0" w:color="808080"/>` +
    `<w:insideV w:val="single" w:sz="8" w:space="0" w:color="808080"/>` +
    `</w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>` +
    `<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:shd w:val="clear" w:fill="F2F2F2"/></w:tcPr>` +
    `<w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>负责人</w:t></w:r></w:p></w:tc></w:tr>` +
    `<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>阶段</w:t></w:r></w:p></w:tc>` +
    `<w:tc><w:p><w:r><w:t>上线</w:t></w:r></w:p></w:tc></w:tr>` +
    `<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p><w:r><w:t>复核</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
    `<w:p><w:r><w:t>第一页结束</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:t>第二页开始</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>尾页内容</w:t></w:r></w:p>` +
    `<w:p><w:r>${image}</w:r></w:p>` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>` +
    `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720"/>` +
    `<w:headerReference w:type="default" r:id="rIdHeader1"/><w:footerReference w:type="default" r:id="rIdFooter1"/></w:sectPr>`
  return {
    'word/document.xml': documentXml(body),
    'word/_rels/document.xml.rels': rels(
      `<Relationship Id="rIdExt" Type="${R}/hyperlink" Target="https://example.invalid/x" TargetMode="External"/>`),
    'word/styles.xml': styles,
    'word/numbering.xml': numbering,
    'word/comments.xml': comments,
    'word/header1.xml': header,
    'word/footer1.xml': footer,
    'word/media/image1.png': onePixelPng(),
  }
}

async function selectBodyText(frame, target) {
  await frame.evaluate(targetText => {
    const spans = Array.from(document.querySelectorAll('.docx-page-body .docx-text'))
    const entries = spans.map(span => ({ node: span.firstChild, text: span.textContent || '' }))
    const full = entries.map(entry => entry.text).join('')
    const start = full.indexOf(targetText)
    if (start < 0) throw new Error('找不到要选择的文字：' + targetText)
    const end = start + targetText.length
    const range = document.createRange()
    let position = 0
    let started = false
    for (const entry of entries) {
      const length = entry.text.length
      const from = Math.max(start, position)
      const to = Math.min(end, position + length)
      if (to > from) {
        if (!started) {
          range.setStart(entry.node, from - position)
          started = true
        }
        range.setEnd(entry.node, to - position)
      }
      position += length
    }
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  }, target)
}

async function setBodyCaret(frame, spanText, offset) {
  await frame.evaluate(({ spanText: text, offset: at }) => {
    const spans = Array.from(document.querySelectorAll('.docx-page-body .docx-text'))
    const span = spans.find(item => (item.textContent || '').includes(text))
    if (!span || !span.firstChild) throw new Error('找不到光标位置：' + text)
    const index = (span.textContent || '').indexOf(text) + at
    const range = document.createRange()
    range.setStart(span.firstChild, Math.max(0, Math.min(index, span.textContent.length)))
    range.collapse(true)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  }, { spanText, offset })
}

function decodeExport(base64) {
  const raw = String(base64 || '').replace(/^data:[^,]*,/, '')
  return new Uint8Array(Buffer.from(raw, 'base64'))
}

test('DOCX 高保真预览：样式、列表、表格、图片、批注、修订、分页与页眉页脚', async t => {
  const frame = await withOffice(t, richEntries(), 'docx')
  const page = frame.page()

  assert.equal(await frame.locator('.docx-page').count(), 2)
  const pageTexts = await frame.locator('.docx-page').allTextContents()
  assert.match(pageTexts[0], /季度复盘/)
  assert.match(pageTexts[0], /第一页结束/)
  assert.doesNotMatch(pageTexts[0], /第二页开始/)
  assert.match(pageTexts[1], /第二页开始/)
  assert.match(pageTexts[1], /尾页内容/)
  assert.match(await frame.locator('.docx-page-head').first().textContent(), /季度复盘 · 内部资料/)
  const footers = await frame.locator('.docx-page-foot').allTextContents()
  assert.match(footers[0], /第 1 页 \/ 共 2 页/)
  assert.match(footers[1], /第 2 页 \/ 共 2 页/)

  const styles = await frame.evaluate(() => {
    const headingSpan = document.querySelector('.docx-h1 .docx-text')
    const spans = Array.from(document.querySelectorAll('.docx-page-body .docx-text'))
    const find = text => spans.find(span => span.textContent === text)
    const bold = find('加粗强调')
    const italic = find('斜体')
    const mono = find('代码片段')
    const title = document.querySelector('.docx-page-head .docx-text')
    const markers = Array.from(document.querySelectorAll('.docx-list-marker')).map(el => el.textContent)
    const table = document.querySelector('.docx-table')
    const rows = Array.from(table.querySelectorAll('tr'))
    const headerTh = rows[0].querySelector('th')
    const vmerge = rows[1].querySelector('td')
    const commentRange = document.querySelector('.docx-comment-range')
    const ins = document.querySelector('.docx-ins')
    const del = document.querySelector('.docx-del')
    const img = document.querySelector('.docx-image')
    return {
      headingSize: getComputedStyle(headingSpan).fontSize,
      headingWeight: getComputedStyle(headingSpan).fontWeight,
      headingColor: getComputedStyle(headingSpan).color,
      headingFont: getComputedStyle(headingSpan).fontFamily,
      boldWeight: getComputedStyle(bold).fontWeight,
      boldColor: getComputedStyle(bold).color,
      italicStyle: getComputedStyle(italic).fontStyle,
      monoSize: getComputedStyle(mono).fontSize,
      monoFont: getComputedStyle(mono).fontFamily,
      titleColor: getComputedStyle(title).color,
      markers,
      tables: document.querySelectorAll('.docx-table').length,
      rowCount: rows.length,
      headerTag: headerTh?.tagName,
      headerBg: headerTh ? getComputedStyle(headerTh).backgroundColor : '',
      vmergeSpan: vmerge?.rowSpan,
      commentRangeText: commentRange?.textContent,
      insText: ins?.textContent,
      insDecoration: ins ? getComputedStyle(ins).textDecorationLine : '',
      delText: del?.textContent,
      delDecoration: del ? getComputedStyle(del).textDecorationLine : '',
      delLineThrough: del ? getComputedStyle(del).textDecorationStyle : '',
      imgSrc: img?.getAttribute('src') || '',
      imgAlt: img?.getAttribute('alt') || '',
      links: document.querySelectorAll('.docx-link').length,
      anchors: document.querySelectorAll('.docx-page-body a[href]').length,
      externalUrl: document.querySelector('.docx-link')?.title || '',
    }
  })

  assert.equal(styles.headingSize, '21.33px')
  assert.equal(styles.headingWeight, '700')
  assert.equal(styles.headingColor, 'rgb(47, 84, 150)')
  assert.match(styles.headingFont, /Georgia/)
  assert.equal(styles.boldWeight, '700')
  assert.equal(styles.boldColor, 'rgb(192, 0, 0)')
  assert.equal(styles.italicStyle, 'italic')
  assert.equal(styles.monoSize, '13.33px')
  assert.match(styles.monoFont, /Courier New/)
  assert.deepEqual(styles.markers, ['•', '•', '1.', '2.'])
  assert.equal(styles.tables, 1)
  assert.equal(styles.rowCount, 3)
  assert.equal(styles.headerTag, 'TH')
  assert.equal(styles.headerBg, 'rgb(242, 242, 242)')
  assert.equal(styles.vmergeSpan, 2)
  assert.equal(styles.commentRangeText, '需要复核的结论')
  assert.equal(styles.insText, '已通过')
  assert.match(styles.insDecoration, /underline/)
  assert.equal(styles.delText, '旧结论')
  assert.match(styles.delDecoration, /line-through/)
  assert.equal(styles.imgAlt, '方形标志')
  assert.match(styles.imgSrc, /^data:image\/png;base64,/)
  assert.equal(styles.links, 1)
  assert.equal(styles.anchors, 0)
  assert.match(styles.externalUrl, /预览中不可打开/)

  // Comments: marker is a real button, activates range and card; locate returns focus to marker.
  assert.equal(await frame.locator('.docx-comment-mark').count(), 1)
  assert.equal(await frame.locator('.docx-comment-card').count(), 1)
  assert.match(await frame.locator('.docx-comment-card').innerText(), /陈岚/)
  assert.match(await frame.locator('.docx-comment-card').innerText(), /请补充复核人意见/)
  await frame.locator('.docx-comment-mark').click()
  assert.equal(await frame.locator('.docx-comment-mark').getAttribute('aria-pressed'), 'true')
  assert.ok(await frame.locator('.docx-comment-card').evaluate(el => el.classList.contains('is-active')))
  assert.ok(await frame.locator('.docx-comment-range').evaluate(el => el.classList.contains('is-active')))
  await frame.locator('.docx-locate').click()
  const focusedIsMarker = await frame.evaluate(() => document.activeElement?.classList.contains('docx-comment-mark'))
  assert.equal(focusedIsMarker, true)

  // Tracked changes aside.
  const revItems = await frame.locator('.docx-rev-item').allInnerTexts()
  assert.equal(revItems.length, 2)
  assert.match(revItems[0], /插入/)
  assert.match(revItems[0], /审稿人/)
  assert.match(revItems[0], /已通过/)
  assert.match(revItems[1], /删除/)
  assert.match(revItems[1], /旧结论/)

  // Responsive narrow view, no horizontal overflow.
  await page.setViewportSize({ width: 1280, height: 900 })
  assert.ok(await frame.evaluate(() => {
    const viewer = document.querySelector('#viewer')
    return viewer.scrollWidth <= viewer.clientWidth + 1
  }))
  await page.setViewportSize({ width: 320, height: 720 })
  await frame.waitForFunction(() => window.innerWidth <= 320)
  const narrow = await frame.evaluate(() => {
    const viewer = document.querySelector('#viewer')
    const pageEl = document.querySelector('.docx-page')
    const bar = document.querySelector('.docx-bar')
    return {
      viewerOverflow: viewer.scrollWidth - viewer.clientWidth,
      pageWidth: pageEl.getBoundingClientRect().width,
      pageOverflow: pageEl.scrollWidth - pageEl.clientWidth,
      barWidth: bar.getBoundingClientRect().width,
      barOverflow: bar.scrollWidth - bar.clientWidth,
      sidePosition: getComputedStyle(document.querySelector('.docx-page-head')).position,
    }
  })
  assert.ok(narrow.viewerOverflow <= 1, 'viewer overflow ' + narrow.viewerOverflow)
  assert.ok(narrow.pageWidth <= 320)
  assert.ok(narrow.pageOverflow <= 1, 'page overflow ' + narrow.pageOverflow)
  assert.ok(narrow.barWidth <= 320)
  assert.ok(narrow.barOverflow <= 1, 'bar overflow ' + narrow.barOverflow)
  assert.equal(narrow.sidePosition, 'static')
  assert.equal(await frame.locator('.docx-ins').count(), 1)

  // Dark theme tokens apply to the paper and text, and doc colors adapt.
  const dark = await frame.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
    const pageEl = document.querySelector('.docx-page')
    const normal = document.querySelector('.docx-page-body .docx-p:not(.docx-h1) .docx-text')
    const heading = document.querySelector('.docx-h1 .docx-text')
    return {
      pageBg: getComputedStyle(pageEl).backgroundColor,
      pageColor: getComputedStyle(pageEl).color,
      textColor: getComputedStyle(normal).color,
      normalText: normal.textContent,
      normalClass: normal.className,
      theme: document.documentElement.dataset.theme,
      headingColor: getComputedStyle(heading).color,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
    }
  })
  assert.equal(dark.pageBg, 'rgb(28, 28, 27)')
  assert.equal(dark.textColor, dark.pageColor, JSON.stringify(dark))
  assert.notEqual(dark.headingColor, 'rgb(47, 84, 150)')
})

test('DOCX 轻量修订：避开已有修订、删除/改写/插入、导出副本且不污染原件', async t => {
  const styles = `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:after="160"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`
  const comments = `<w:comments xmlns:w="${W}"><w:comment w:id="0" w:author="陈岚" w:date="2024-06-02T09:30:00Z">` +
    `<w:p><w:r><w:t>复核条款保持原样。</w:t></w:r></w:p></w:comment></w:comments>`
  const body =
    `<w:p><w:r><w:t>我们可以</w:t></w:r>` +
    `<w:r><w:rPr><w:b/></w:rPr><w:t>直接发布</w:t></w:r>` +
    `<w:r><w:rPr><w:i/><w:color w:val="C00000"/></w:rPr><w:t>但需要</w:t></w:r>` +
    `<w:commentRangeStart w:id="0"/><w:r><w:t>复核条款</w:t></w:r>` +
    `<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>` +
    `<w:r><w:t>。</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>上线时间定在周五下午，请确认。</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>说明：</w:t></w:r>` +
    `<w:ins w:id="7" w:author="审稿人" w:date="2024-05-01T08:00:00Z"><w:r><w:t>已审</w:t></w:r></w:ins>` +
    `<w:del w:id="8" w:author="审稿人" w:date="2024-05-01T08:00:00Z"><w:r><w:delText>旧稿</w:delText></w:r></w:del>` +
    `<w:r><w:t>。</w:t></w:r></w:p>` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>`
  const entries = {
    'word/document.xml': documentXml(body),
    'word/_rels/document.xml.rels': rels(),
    'word/styles.xml': styles,
    'word/comments.xml': comments,
  }
  const frame = await withOffice(t, entries, 'docx')
  const page = frame.page()
  const status = frame.locator('.docx-status')
  const exportBtn = frame.locator('.docx-bar-end button')

  assert.equal(await exportBtn.isDisabled(), true)
  assert.equal(await frame.locator('.docx-rev-item').count(), 2)
  assert.equal(await frame.locator('.docx-comment-card').count(), 1)

  // Selecting inside an existing tracked change must be refused without mutating anything.
  await selectBodyText(frame, '已审')
  await frame.locator('button', { hasText: '删除所选' }).click()
  assert.match(await status.innerText(), /已有修订/)
  assert.ok(await status.evaluate(el => el.classList.contains('is-error')))
  assert.equal(await frame.locator('.docx-rev-item').count(), 2)
  assert.equal(await frame.locator('.docx-del').count(), 1)
  assert.equal(await page.evaluate(() => window.exportedBase64), null)

  // Empty replacement text is refused and selection remains usable.
  await selectBodyText(frame, '周五下午')
  await frame.locator('button', { hasText: '改写所选' }).click()
  assert.match(await status.innerText(), /请输入/)
  assert.equal(await frame.locator('.docx-rev-item').count(), 2)

  // Multi-paragraph selection is refused.
  await frame.evaluate(() => {
    const spans = Array.from(document.querySelectorAll('.docx-page-body .docx-text'))
    const first = spans.find(span => (span.textContent || '').includes('我们可以'))
    const last = spans.find(span => (span.textContent || '').includes('请确认'))
    const range = document.createRange()
    range.setStart(first.firstChild, 0)
    range.setEnd(last.firstChild, last.textContent.length)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await frame.locator('button', { hasText: '删除所选' }).click()
  assert.match(await status.innerText(), /同一段落/)
  assert.equal(await frame.locator('.docx-rev-item').count(), 2)

  // Delete spanning a bold run and part of an italic/colored run; comment stays intact.
  await selectBodyText(frame, '直接发布但需要')
  await frame.locator('button', { hasText: '删除所选' }).click()
  assert.ok(await status.evaluate(el => el.classList.contains('is-ok')))
  assert.match(await status.innerText(), /已添加删除修订/)
  assert.equal(await frame.locator('.docx-comment-card').count(), 1)
  assert.equal(await frame.locator('.docx-comment-mark').count(), 1)
  assert.equal(await frame.locator('.docx-comment-range').innerText(), '复核条款')
  const delInfo = await frame.evaluate(() => {
    const del = document.querySelector('.docx-del')
    const spans = Array.from(del.querySelectorAll('.docx-text'))
    return {
      text: del.textContent,
      bold: spans.some(span => getComputedStyle(span).fontWeight === '700'),
      italic: spans.some(span => getComputedStyle(span).fontStyle === 'italic'),
      count: document.querySelectorAll('.docx-del').length,
    }
  })
  assert.equal(delInfo.text, '直接发布但需要')
  assert.equal(delInfo.bold, true)
  assert.equal(delInfo.italic, true)
  assert.equal(delInfo.count, 2)
  assert.equal(await frame.locator('.docx-rev-item').count(), 3)
  assert.equal(await exportBtn.isDisabled(), false)

  // Replace selected words with tracked del + ins.
  await selectBodyText(frame, '周五下午')
  await frame.locator('.docx-input').fill('下周一上午')
  await frame.locator('button', { hasText: '改写所选' }).click()
  assert.match(await status.innerText(), /已添加改写修订/)
  const replaced = await frame.evaluate(() => ({
    ins: Array.from(document.querySelectorAll('.docx-ins')).map(el => el.textContent),
    del: Array.from(document.querySelectorAll('.docx-del')).map(el => el.textContent),
    revCount: document.querySelectorAll('.docx-rev-item').length,
  }))
  assert.ok(replaced.ins.includes('下周一上午'))
  assert.ok(replaced.del.includes('周五下午'))
  assert.equal(replaced.revCount, 5)

  // Insert at a caret inside an existing run preserves surrounding text.
  await setBodyCaret(frame, '，请确认。', 4)
  await frame.locator('.docx-input').fill('（加急）')
  await frame.locator('button', { hasText: '插入' }).click()
  assert.match(await status.innerText(), /已添加插入修订/)
  assert.equal(await frame.locator('.docx-ins', { hasText: '（加急）' }).count(), 1)

  // Export and inspect the real DOCX output.
  await exportBtn.click()
  await page.waitForFunction(() => window.exportedBase64)
  assert.match(await status.innerText(), /已导出/)
  assert.equal(await exportBtn.isDisabled(), true)
  assert.equal(await exportBtn.textContent(), '已导出副本')
  const firstExport = await page.evaluate(() => window.exportedBase64)
  const files = unzipSync(decodeExport(firstExport))
  const outXml = strFromU8(files['word/document.xml'])
  const originalXml = entries['word/document.xml']
  assert.notEqual(outXml, originalXml)
  assert.equal(strFromU8(files['word/comments.xml']), comments)
  assert.equal(strFromU8(files['word/styles.xml']), styles)
  assert.equal(strFromU8(files['word/_rels/document.xml.rels']), entries['word/_rels/document.xml.rels'])
  assert.match(outXml, /<w:ins\b[^>]*w:author="本机用户"/)
  assert.match(outXml, /<w:del\b[^>]*w:author="本机用户"/)
  assert.match(outXml, /<w:delText[^>]*>直接发布<\/w:delText>/)
  assert.match(outXml, /<w:delText[^>]*>但需要<\/w:delText>/)
  assert.match(outXml, /<w:delText[^>]*>周五下午<\/w:delText>/)
  assert.match(outXml, /<w:t[^>]*>下周一上午<\/w:t>/)
  assert.match(outXml, /<w:t[^>]*>（加急）<\/w:t>/)
  assert.match(outXml, /<w:ins\b[^>]*w:id="7"[^>]*w:author="审稿人"/)
  assert.match(outXml, /<w:del\b[^>]*w:id="8"[^>]*w:author="审稿人"/)
  assert.match(outXml, /<w:delText[^>]*>旧稿<\/w:delText>/)
  assert.match(outXml, /w:author="审稿人"[^>]*><w:r><w:t>已审<\/w:t>/)
  // Contiguous deletion runs merged into one w:del but styled individually.
  assert.match(outXml, /<w:del\b[^>]*w:author="本机用户"[^>]*><w:r><w:rPr><w:b\/><\/w:rPr><w:delText[^>]*>直接发布<\/w:delText><\/w:r><w:r><w:rPr><w:i\/><w:color w:val="C00000"\/><\/w:rPr><w:delText[^>]*>但需要<\/w:delText><\/w:r><\/w:del>/)
  const revisionIds = []
  const revTags = outXml.match(/<w:(ins|del)\b[^>]*>/g) || []
  for (const tag of revTags) {
    const match = tag.match(/w:id="([^"]+)"/)
    assert.ok(match, 'revision missing id: ' + tag)
    revisionIds.push(Number(match[1]))
  }
  assert.equal(new Set(revisionIds).size, revisionIds.length)
  assert.ok(revisionIds.every(id => Number.isInteger(id) && id > 0))
  assert.equal(revisionIds.filter(id => id > 8).length, 4)

  // A further edit re-enables export and the second copy still has each revision once.
  await selectBodyText(frame, '复核条款')
  await frame.locator('button', { hasText: '删除所选' }).click()
  assert.equal(await exportBtn.isDisabled(), false)
  assert.equal(await exportBtn.textContent(), '导出修订副本')
  await exportBtn.click()
  await page.waitForFunction(old => window.exportedBase64 && window.exportedBase64 !== old, firstExport)
  const secondExport = await page.evaluate(() => window.exportedBase64)
  const secondFiles = unzipSync(decodeExport(secondExport))
  const secondXml = strFromU8(secondFiles['word/document.xml'])
  assert.equal(strFromU8(secondFiles['word/comments.xml']), comments)
  assert.equal((secondXml.match(/下周一上午/g) || []).length, 1)
  assert.equal((secondXml.match(/（加急）/g) || []).length, 1)
  assert.equal((secondXml.match(/已审/g) || []).length, 1)
  assert.equal((secondXml.match(/旧稿/g) || []).length, 1)
  assert.match(secondXml, /<w:delText[^>]*>复核条款<\/w:delText>/)
  assert.equal((secondXml.match(/<w:del\b/g) || []).length, 4)
  assert.equal((secondXml.match(/<w:ins\b/g) || []).length, 3)
})

test('DOCX 恶意文本与畸形输入：不执行标记、不导航、有错误恢复', async t => {
  const hostile = documentXml(
    `<w:p><w:r><w:rPr><w:sz w:val="99999"/><w:rFonts w:ascii="Bad&quot;Font;color:red"/></w:rPr>` +
    `<w:t>&lt;img src=x onerror=window.__xss=1&gt;</w:t></w:r>` +
    `<w:hyperlink r:id="rIdExt"><w:r><w:t>危险链接</w:t></w:r></w:hyperlink></w:p>` +
    `<w:tbl><w:tblPr><w:tblW w:type="pct" w:w="999999"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>` +
    `<w:tr><w:tc><w:tcPr><w:gridSpan w:val="99999"/></w:tcPr><w:p><w:r><w:t>越界单元格</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
    `<w:sectPr><w:pgSz w:w="1" w:h="1"/><w:pgMar w:top="-10" w:right="-10" w:bottom="-10" w:left="-10"/></w:sectPr>`
  )
  const frame = await withOffice(t, {
    'word/document.xml': hostile,
    'word/_rels/document.xml.rels': rels(
      `<Relationship Id="rIdExt" Type="${R}/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>`),
  }, 'docx')
  const page = frame.page()
  const safe = await frame.evaluate(() => ({
    xss: window.__xss,
    text: document.querySelector('.docx-app').textContent,
    imgInjected: document.querySelectorAll('img[src="x"]').length,
    anchors: document.querySelectorAll('a[href]').length,
    links: document.querySelectorAll('.docx-link').length,
    fontSize: getComputedStyle(document.querySelector('.docx-text')).fontSize,
    viewerOverflow: (() => {
      const viewer = document.querySelector('#viewer')
      return viewer.scrollWidth - viewer.clientWidth
    })(),
    pageWidth: document.querySelector('.docx-page').getBoundingClientRect().width,
  }))
  assert.equal(safe.xss, undefined)
  assert.equal(safe.imgInjected, 0)
  assert.equal(safe.anchors, 0)
  assert.equal(safe.links, 1)
  assert.match(safe.text, /<img src=x onerror=window\.__xss=1>/)
  assert.equal(safe.fontSize, '200px')
  assert.ok(safe.pageWidth > 0)
  assert.ok(safe.viewerOverflow <= 1)

  // Editing hostile text keeps XML text escaped in the exported copy.
  await selectBodyText(frame, '<img src=x onerror=window.__xss=1>')
  await frame.locator('button', { hasText: '删除所选' }).click()
  await frame.locator('.docx-bar-end button').click()
  await page.waitForFunction(() => window.exportedBase64)
  const exported = strFromU8(unzipSync(decodeExport(await page.evaluate(() => window.exportedBase64)))['word/document.xml'])
  assert.match(exported, /<w:delText[^>]*>&lt;img src=x onerror=window\.__xss=1&gt;<\/w:delText>/)
  assert.doesNotMatch(exported, /<img src=x/)

  // Missing document part reports a Chinese error through the host error state.
  const broken = await withOffice(t, { 'word/styles.xml': `<w:styles xmlns:w="${W}"/>` }, 'docx')
  assert.match(await broken.locator('[role=alert]').innerText(), /缺少 Word 正文|文档/)

  // A valid empty document keeps a recoverable empty state and disables export.
  const empty = await withOffice(t, {
    'word/document.xml': documentXml('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>'),
  }, 'docx')
  assert.match(await empty.locator('.docx-empty').innerText(), /没有可显示的正文内容/)
  assert.equal(await empty.locator('.docx-bar-end button').isDisabled(), true)
})

test('DOCX 源码约束：CSS 仅用宿主 Token、无内联 HTML 或弹窗', () => {
  const css = readFileSync(new URL('../src/docx.css', import.meta.url), 'utf8')
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i)
  assert.doesNotMatch(css, /(?:^|[^\w-])(?:rgba?|hsla?)\(/i)
  assert.doesNotMatch(css, /@font-face|url\(/i)
  assert.match(css, /var\(--paper\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /var\(--subtle\)/)
  assert.match(css, /var\(--blue\)/)
  assert.match(css, /:focus-visible/)
  const dir = new URL('../src/', import.meta.url)
  const files = readdirSync(dir).filter(name => /^docx.*\.js$/.test(name))
  assert.ok(files.length >= 4)
  for (const file of files) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML/)
    assert.doesNotMatch(source, /\beval\s*\(|new Function\s*\(/)
    assert.doesNotMatch(source, /\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(/)
    assert.doesNotMatch(source, /\son[a-z]+\s*=\s*["']/i)
    assert.doesNotMatch(source, /<script|javascript:/i)
  }
})
