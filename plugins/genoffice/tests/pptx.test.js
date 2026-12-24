import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { withOffice } from './harness.js'

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function withPptx(t, entries = mainEntries(), options) {
  const frame = await withOffice(t, entries, 'pptx', options)
  // Wait for the host surface's entrance transform before the first pointer action.
  await frame.evaluate(async () => {
    await document.fonts.ready
    await Promise.all(document.getAnimations().map(animation => animation.finished))
  })
  return frame
}

function esc(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
function near(actual, expected, tolerance = 0.35) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} 应接近 ${expected}`)
}
function presentationXml(ids, size = { cx: 12192000, cy: 6858000 }) {
  const tags = ids.map((id, index) => `<p:sldId id="${256 + index}" r:id="${id}"/>`).join('')
  return `<p:presentation xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}">` +
    `<p:sldIdLst>${tags}</p:sldIdLst>` +
    `<p:sldSz cx="${size.cx}" cy="${size.cy}"/></p:presentation>`
}
function relsXml(items) {
  return `<Relationships xmlns="${PKG}">` + items.map(item =>
    `<Relationship Id="${item.id}" Type="${item.type}" Target="${esc(item.target)}"` +
    (item.external ? ' TargetMode="External"' : '') + '/>').join('') + '</Relationships>'
}
function treeOpen(extra = '') {
  return '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${extra}`
}
function slideXml(content, name = '幻灯片', attrs = '') {
  return `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"${attrs}>` +
    `<p:cSld name="${esc(name)}"><p:spTree>${treeOpen(content)}</p:spTree></p:cSld></p:sld>`
}
function layoutXml() {
  const titlePh = `<p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="Title Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="457200" y="274320"/><a:ext cx="11277600" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>
    <p:txBody><a:bodyPr anchor="b"/><a:lstStyle><a:lvl1pPr algn="l"><a:defRPr sz="2800" b="1"/></a:lvl1pPr></a:lstStyle><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody>
  </p:sp>`
  const bodyPh = `<p:sp>
    <p:nvSpPr><p:cNvPr id="3" name="Body Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1" type="body"/></p:nvPr></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="914400" y="1600200"/><a:ext cx="10210800" cy="4114800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody>
  </p:sp>`
  return `<p:sldLayout xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}" type="title">
    <p:cSld name="标题版式">
      <p:bg><p:bgPr><a:solidFill><a:srgbClr val="F4F1EA"/></a:solidFill></p:bgPr></p:bg>
      <p:spTree>${treeOpen(titlePh + bodyPh)}</p:spTree>
    </p:cSld>
  </p:sldLayout>`
}
function masterXml() {
  return `<p:sldMaster xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}">
    <p:cSld name="母版"><p:spTree>${treeOpen()}</p:spTree></p:cSld>
    <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
    <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
  </p:sldMaster>`
}
function themeXml() {
  return `<a:theme xmlns:a="${A}" name="Test Theme">
    <a:themeElements>
      <a:clrScheme name="Test">
        <a:dk1><a:srgbClr val="1F2937"/></a:dk1>
        <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
        <a:dk2><a:srgbClr val="111827"/></a:dk2>
        <a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>
        <a:accent1><a:srgbClr val="C05621"/></a:accent1>
        <a:accent2><a:srgbClr val="2F6FED"/></a:accent2>
        <a:accent3><a:srgbClr val="0F7B6C"/></a:accent3>
        <a:accent4><a:srgbClr val="C47F17"/></a:accent4>
        <a:accent5><a:srgbClr val="7C5DFA"/></a:accent5>
        <a:accent6><a:srgbClr val="D94343"/></a:accent6>
        <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
        <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
      </a:clrScheme>
      <a:fontScheme name="Test">
        <a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface=""/></a:majorFont>
        <a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/></a:minorFont>
      </a:fontScheme>
      <a:fmtScheme name="Test">
        <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
        <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
        <a:effectStyleLst><a:effectStyle/></a:effectStyleLst>
        <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
      </a:fmtScheme>
    </a:themeElements>
  </a:theme>`
}

function mainEntries({ notes = false } = {}) {
  const notesRel = { id: 'rId8', type: RT + '/notesSlide', target: '../notesSlides/notesSlide7.xml' }
  const intro = slideXml(`
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr anchor="b"/><a:lstStyle/><a:p><a:pPr algn="ctr"/>
        <a:r><a:rPr lang="zh-CN" sz="3200" b="1"><a:solidFill><a:srgbClr val="1F2937"/></a:solidFill></a:rPr><a:t>产品季度回顾</a:t></a:r>
      </a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph idx="1" type="body"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/>
        <a:p><a:pPr marL="342900" indent="-342900"><a:buChar char="•"/></a:pPr>
          <a:r><a:rPr lang="zh-CN" sz="2000"/><a:t>本季度</a:t></a:r>
          <a:r><a:rPr lang="zh-CN" sz="2000" b="1"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:rPr><a:t> 增长 12%</a:t></a:r>
        </a:p>
        <a:p><a:pPr algn="r"/><a:r><a:rPr lang="zh-CN" sz="1800" i="1"><a:solidFill><a:srgbClr val="5B6472"/></a:solidFill></a:rPr><a:t>Q3 回顾 · 2026</a:t></a:r></a:p>
      </p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="按钮"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="762000" y="5500000"/><a:ext cx="3048000" cy="762000"/></a:xfrm>
        <a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>
        <a:solidFill><a:srgbClr val="2F6FED"/></a:solidFill>
        <a:ln w="19050"><a:solidFill><a:srgbClr val="1B4FBF"/></a:solidFill></a:ln></p:spPr>
      <p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/>
        <a:r><a:rPr sz="1800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>查看详情</a:t></a:r>
      </a:p></p:txBody>
    </p:sp>
    <p:cxnSp>
      <p:nvCxnSpPr><p:cNvPr id="5" name="分隔线"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>
      <p:spPr><a:xfrm><a:off x="762000" y="5029200"/><a:ext cx="3048000" cy="0"/></a:xfrm>
        <a:prstGeom prst="line"><a:avLst/></a:prstGeom>
        <a:ln w="12700"><a:solidFill><a:srgbClr val="94A3B8"/></a:solidFill></a:ln></p:spPr>
    </p:cxnSp>`, '封面')
  const data = slideXml(`
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>关键数据</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:grpSp>
      <p:nvGrpSpPr><p:cNvPr id="10" name="组合"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="609600" y="1600200"/><a:ext cx="4572000" cy="2743200"/><a:chOff x="0" y="0"/><a:chExt cx="457200" cy="228600"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="11" name="组内矩形"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="228600" cy="114300"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="12" name="组内椭圆"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="228600" y="114300"/><a:ext cx="114300" cy="114300"/></a:xfrm><a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="1F2937"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>
      </p:sp>
    </p:grpSp>
    <p:pic>
      <p:nvPicPr><p:cNvPr id="20" name="增长图" descr="季度增长图"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
      <p:spPr><a:xfrm><a:off x="5486400" y="1600200"/><a:ext cx="1828800" cy="1371600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
    </p:pic>
    <p:pic>
      <p:nvPicPr><p:cNvPr id="21" name="外链图" descr="外部图片"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rId3"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
      <p:spPr><a:xfrm><a:off x="7315200" y="1600200"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
    </p:pic>
    <p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="30" name="数据表"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm><a:off x="609600" y="4572000"/><a:ext cx="6400800" cy="1371600"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
        <a:tbl><a:tblPr firstRow="1"/><a:tblGrid><a:gridCol w="1600200"/><a:gridCol w="1600200"/><a:gridCol w="1600200"/></a:tblGrid>
          <a:tr h="685800">
            <a:tc>
              <a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1600" b="1"/><a:t>指标</a:t></a:r></a:p></a:txBody>
              <a:tcPr marL="91440" marR="91440" marT="45720" marB="45720">
                <a:solidFill><a:srgbClr val="F3F4F6"/></a:solidFill>
                <a:lnL w="12700"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:lnL>
                <a:lnR w="12700"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:lnR>
                <a:lnT w="12700"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:lnT>
                <a:lnB w="12700"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:lnB>
              </a:tcPr>
            </a:tc>
            <a:tc gridSpan="2">
              <a:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:r><a:rPr sz="1600" b="1"><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></a:rPr><a:t>数值与状态</a:t></a:r></a:p></a:txBody>
              <a:tcPr anchor="ctr"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:tcPr>
            </a:tc>
          </a:tr>
          <a:tr h="685800">
            <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1600"/><a:t>转化率</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
            <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1600" b="1"/><a:t>12.8%</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
            <a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1600"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:rPr><a:t>上升</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
          </a:tr>
        </a:tbl>
      </a:graphicData></a:graphic>
    </p:graphicFrame>`, '数据')
  return {
    'ppt/presentation.xml': presentationXml(['rId2', 'rId1']),
    'ppt/_rels/presentation.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/slide`, target: 'slides/slideData.xml' },
      { id: 'rId2', type: `${RT}/slide`, target: 'slides/slideIntro.xml' },
    ]),
    'ppt/slides/slideIntro.xml': intro,
    'ppt/slides/_rels/slideIntro.xml.rels': relsXml([
      ...(notes ? [notesRel] : []),
      { id: 'rId1', type: `${RT}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' },
    ]),
    'ppt/slides/slideData.xml': data,
    'ppt/slides/_rels/slideData.xml.rels': relsXml([
      ...(notes ? [{ ...notesRel, external: true }] : []),
      { id: 'rId1', type: `${RT}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: `${RT}/image`, target: '../media/pixel.png' },
      { id: 'rId3', type: `${RT}/image`, target: 'https://example.invalid/x.png', external: true },
    ]),
    'ppt/slideLayouts/slideLayout1.xml': layoutXml(),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/slideMaster`, target: '../slideMasters/slideMaster1.xml' },
    ]),
    'ppt/slideMasters/slideMaster1.xml': masterXml(),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/theme`, target: '../theme/theme1.xml' },
    ]),
    'ppt/theme/theme1.xml': themeXml(),
    'ppt/media/pixel.png': PNG,
  }
}

function simpleSlide(title, body, name = title) {
  return slideXml(`
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400" b="1"/><a:t>${esc(title)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1600"/><a:t>${esc(body)}</a:t></a:r></a:p></p:txBody>
    </p:sp>`, name)
}

test('pptx · 关系顺序、布局继承、形状/分组/图片/表格与交互', async t => {
  const frame = await withPptx(t)
  const page = frame.page()
  const viewer = frame.locator('#viewer')

  assert.equal(await viewer.locator('.pptx-outline-title').allTextContents().then(list => list.join('|')), '产品季度回顾|关键数据')
  const outlineItems = viewer.locator('.pptx-outline-item')
  assert.equal(await outlineItems.count(), 2)
  assert.equal(await outlineItems.nth(0).getAttribute('aria-current'), 'true')
  assert.equal(await frame.getByRole('button', { name: '上一页' }).isDisabled(), true)
  assert.equal(await frame.getByRole('button', { name: '下一页' }).isDisabled(), false)
  assert.equal(await viewer.locator('.pptx-page-input').inputValue(), '1')
  assert.equal(await viewer.locator('.pptx-page-total').textContent(), '/ 2 页')
  assert.equal(await viewer.locator('.pptx-outline-toggle').getAttribute('aria-expanded'), 'true')

  const introCanvas = viewer.locator('.pptx-stage .pptx-canvas')
  assert.equal(await introCanvas.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(244, 241, 234)')
  const titleBox = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '产品季度回顾' }).evaluate(el => {
    const s = getComputedStyle(el)
    const run = el.querySelector('.pptx-r')
    const rs = getComputedStyle(run)
    return {
      left: parseFloat(s.left), top: parseFloat(s.top),
      width: parseFloat(s.width), height: parseFloat(s.height),
      fontSize: parseFloat(rs.fontSize), fontWeight: rs.fontWeight, color: rs.color,
    }
  })
  near(titleBox.left, 48)
  near(titleBox.top, 28.8)
  near(titleBox.width, 1184)
  near(titleBox.height, 120)
  near(titleBox.fontSize, 3200 / 75)
  assert.equal(titleBox.fontWeight, '700')
  assert.equal(titleBox.color, 'rgb(31, 41, 55)')

  const bodyBox = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '本季度' }).evaluate(el => {
    const s = getComputedStyle(el)
    const runs = [...el.querySelectorAll('.pptx-r')].map(run => ({
      text: run.textContent,
      color: getComputedStyle(run).color,
      weight: getComputedStyle(run).fontWeight,
    }))
    return {
      left: parseFloat(s.left), top: parseFloat(s.top),
      width: parseFloat(s.width), height: parseFloat(s.height),
      bullet: el.querySelector('.pptx-bullet')?.textContent || '',
      runs,
    }
  })
  near(bodyBox.left, 96)
  near(bodyBox.top, 168)
  near(bodyBox.width, 1072)
  near(bodyBox.height, 432)
  assert.equal(bodyBox.bullet, '•')
  const accentRun = bodyBox.runs.find(run => run.text.includes('增长 12%'))
  assert.ok(accentRun)
  assert.equal(accentRun.color, 'rgb(192, 86, 33)')
  assert.equal(accentRun.weight, '700')

  const buttonShape = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '查看详情' }).evaluate(el => {
    const geom = el.querySelector('.pptx-geom')
    const s = getComputedStyle(geom)
    return {
      bg: s.backgroundColor, borderWidth: s.borderTopWidth, borderColor: s.borderTopColor,
      radius: parseFloat(s.borderTopLeftRadius), textAlign: getComputedStyle(el.querySelector('.pptx-p')).textAlign,
    }
  })
  assert.equal(buttonShape.bg, 'rgb(47, 111, 237)')
  assert.equal(buttonShape.borderWidth, '2px')
  assert.equal(buttonShape.borderColor, 'rgb(27, 79, 191)')
  assert.ok(buttonShape.radius > 0)
  assert.equal(buttonShape.textAlign, 'center')

  const connectorLine = viewer.locator('.pptx-stage .pptx-connector svg line')
  assert.equal(await connectorLine.count(), 1)
  assert.equal(await connectorLine.getAttribute('stroke'), '#94a3b8')
  assert.equal(Number(await connectorLine.getAttribute('x2')), 320)
  assert.ok(Number(await connectorLine.getAttribute('y2')) <= 1.01)

  const frameScale = await viewer.evaluate(el => {
    const frameEl = el.querySelector('.pptx-frame')
    const stageEl = el.querySelector('.pptx-stage')
    return {
      scale: frameEl.firstElementChild.getBoundingClientRect().width / frameEl.firstElementChild.offsetWidth,
      frameWidth: parseFloat(getComputedStyle(frameEl).width),
      stageWidth: stageEl.clientWidth,
    }
  })
  assert.ok(frameScale.scale > 0, JSON.stringify(frameScale))
  near(frameScale.frameWidth, 1280 * frameScale.scale, 1)
  assert.ok(frameScale.frameWidth <= frameScale.stageWidth)

  await frame.getByRole('button', { name: '下一页' }).click()
  assert.equal(await viewer.locator('.pptx-page-input').inputValue(), '2')
  assert.equal(await frame.getByRole('button', { name: '下一页' }).isDisabled(), true)
  assert.equal(await frame.getByRole('button', { name: '上一页' }).isDisabled(), false)
  assert.equal(await viewer.locator('.pptx-outline-item[aria-current="true"] .pptx-outline-title').textContent(), '关键数据')
  assert.ok((await viewer.locator('.pptx-sr').textContent()).includes('第 2 页，共 2 页，关键数据'))

  const dataTitle = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '关键数据' }).evaluate(el => {
    const run = el.querySelector('.pptx-r')
    const rs = getComputedStyle(run)
    return { fontSize: parseFloat(rs.fontSize), weight: rs.fontWeight, color: rs.color }
  })
  near(dataTitle.fontSize, 2800 / 75)
  assert.equal(dataTitle.weight, '700')
  assert.equal(dataTitle.color, 'rgb(31, 41, 55)')

  const group = await viewer.locator('.pptx-stage .pptx-group').evaluate(el => {
    const gs = getComputedStyle(el)
    const children = [...el.querySelectorAll(':scope > .pptx-shape')].map(shape => {
      const s = getComputedStyle(shape)
      const geom = shape.querySelector('.pptx-geom')
      return {
        left: parseFloat(s.left), top: parseFloat(s.top),
        width: parseFloat(s.width), height: parseFloat(s.height),
        bg: getComputedStyle(geom).backgroundColor,
        radius: geom.style.borderRadius,
      }
    })
    return { left: parseFloat(gs.left), top: parseFloat(gs.top), width: parseFloat(gs.width), height: parseFloat(gs.height), children }
  })
  near(group.left, 64)
  near(group.top, 168)
  near(group.width, 480)
  near(group.height, 288)
  assert.equal(group.children.length, 2)
  near(group.children[0].width, 240)
  near(group.children[0].height, 144)
  assert.equal(group.children[0].bg, 'rgb(192, 86, 33)')
  near(group.children[1].left, 240)
  near(group.children[1].top, 144)
  assert.equal(group.children[1].width, 120)
  assert.equal(group.children[1].height, 144)
  assert.equal(group.children[1].bg, 'rgb(31, 41, 55)')
  assert.equal(group.children[1].radius, '50%')

  const pic = viewer.locator('.pptx-stage img.pptx-pic')
  assert.equal(await pic.count(), 1)
  assert.equal(await pic.getAttribute('alt'), '季度增长图')
  assert.ok((await pic.getAttribute('src')).startsWith('data:image/png;base64,'))
  const picBox = await pic.evaluate(el => {
    const s = getComputedStyle(el)
    return { left: parseFloat(s.left), top: parseFloat(s.top), width: parseFloat(s.width), height: parseFloat(s.height) }
  })
  near(picBox.left, 576)
  near(picBox.top, 168)
  near(picBox.width, 192)
  near(picBox.height, 144)
  assert.equal(await viewer.locator('.pptx-stage .pptx-pic-missing').count(), 1)
  assert.equal(await viewer.locator('.pptx-stage .pptx-pic-missing').textContent(), '图片无法显示')
  assert.equal(await viewer.locator('a, script').count(), 0)
  assert.equal(await viewer.locator('.pptx-stage img').count(), 1)

  const table = viewer.locator('.pptx-stage table.pptx-table')
  assert.equal(await table.count(), 1)
  near(parseFloat(await table.evaluate(el => getComputedStyle(el).width)), 672)
  const rows = table.locator('tbody tr')
  assert.equal(await rows.count(), 2)
  assert.equal(await rows.nth(0).locator('td').count(), 2)
  assert.equal(await rows.nth(1).locator('td').count(), 3)
  assert.equal(await rows.nth(0).locator('td').nth(1).getAttribute('colspan'), '2')
  const cell0 = rows.nth(0).locator('td').nth(0)
  assert.equal(await cell0.textContent(), '指标')
  assert.equal(await cell0.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(243, 244, 246)')
  assert.equal(await cell0.evaluate(el => getComputedStyle(el).borderTopWidth), '1px')
  assert.equal(await cell0.evaluate(el => getComputedStyle(el).borderTopColor), 'rgb(209, 213, 219)')
  const cell1 = rows.nth(0).locator('td').nth(1)
  assert.equal(await cell1.textContent(), '数值与状态')
  assert.equal(await cell1.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(192, 86, 33)')
  assert.equal(await cell1.locator('.pptx-r').evaluate(el => getComputedStyle(el).color), 'rgb(255, 255, 255)')
  assert.ok((await viewer.innerText()).includes('转化率'))
  assert.ok((await viewer.innerText()).includes('12.8%'))
  assert.ok((await viewer.innerText()).includes('上升'))

  const input = viewer.locator('.pptx-page-input')
  const go = frame.getByRole('button', { name: '跳转' })
  const pageError = viewer.locator('.pptx-page-error')
  await input.fill('1')
  await go.click()
  assert.equal(await viewer.locator('.pptx-outline-item[aria-current="true"] .pptx-outline-title').textContent(), '产品季度回顾')
  await input.fill('9')
  await go.click()
  assert.equal(await pageError.isVisible(), true)
  assert.ok((await pageError.textContent()).includes('请输入 1–2 之间的页码。'))
  assert.equal(await input.inputValue(), '9')
  assert.equal(await input.getAttribute('aria-invalid'), 'true')
  assert.equal(await viewer.locator('.pptx-outline-item[aria-current="true"] .pptx-outline-title').textContent(), '产品季度回顾')
  await input.fill('2')
  assert.equal(await pageError.isHidden(), true)
  await input.press('Enter')
  assert.equal(await input.inputValue(), '2')
  await input.fill('1')
  await input.press('Escape')
  assert.equal(await input.inputValue(), '2')

  await viewer.locator('.pptx-stage').focus()
  await page.keyboard.press('ArrowLeft')
  assert.equal(await input.inputValue(), '1')
  await page.keyboard.press('End')
  assert.equal(await input.inputValue(), '2')
  await page.keyboard.press('Home')
  assert.equal(await input.inputValue(), '1')
  await page.keyboard.press('ArrowRight')
  assert.equal(await input.inputValue(), '2')

  await viewer.locator('.pptx-outline-toggle').click()
  assert.equal(await viewer.locator('.pptx-outline-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(await viewer.locator('.pptx-outline').isHidden(), true)
  await viewer.locator('.pptx-outline-toggle').click()
  assert.equal(await viewer.locator('.pptx-outline').isVisible(), true)

  await viewer.locator('.pptx-outline-item').nth(0).click()
  assert.equal(await input.inputValue(), '1')
  assert.equal(await viewer.locator('.pptx-outline-item[aria-current="true"] .pptx-outline-title').textContent(), '产品季度回顾')
})

test('pptx · 窄屏 320px、缩略图默认折叠与明暗主题', async t => {
  const entries = {
    'ppt/presentation.xml': presentationXml(['rId1', 'rId2']),
    'ppt/_rels/presentation.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/slide`, target: 'slides/slide1.xml' },
      { id: 'rId2', type: `${RT}/slide`, target: 'slides/slide2.xml' },
    ]),
    'ppt/slides/slide1.xml': simpleSlide('窄屏标题一', '正文内容一'),
    'ppt/slides/slide2.xml': simpleSlide('窄屏标题二', '正文内容二'),
  }
  const frame = await withPptx(t, entries)
  const page = frame.page()
  const viewer = frame.locator('#viewer')

  await page.setViewportSize({ width: 320, height: 640 })
  await viewer.evaluate(el => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }))

  const layout = await viewer.evaluate(el => {
    const body = el.querySelector('.pptx-body')
    const bar = el.querySelector('.pptx-bar')
    const stage = el.querySelector('.pptx-stage')
    const outline = el.querySelector('.pptx-outline')
    const frameEl = el.querySelector('.pptx-frame')
    return {
      bodyDirection: getComputedStyle(body).flexDirection,
      barOverflow: bar.scrollWidth - bar.clientWidth,
      outlineWidth: outline.getBoundingClientRect().width,
      viewerWidth: el.clientWidth,
      viewOverflow: el.scrollWidth - el.clientWidth,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      stageOverflow: stage.scrollWidth - stage.clientWidth,
      frameWidth: frameEl.getBoundingClientRect().width,
      stageWidth: stage.clientWidth,
    }
  })
  assert.equal(layout.bodyDirection, 'column')
  assert.equal(await viewer.locator('.pptx-outline').isHidden(), true)
  await viewer.locator('.pptx-outline-toggle').click()
  assert.equal(await viewer.locator('.pptx-outline').isVisible(), true)
  assert.ok(layout.barOverflow <= 1)
  assert.ok(layout.outlineWidth <= layout.viewerWidth)
  assert.ok(layout.viewOverflow <= 1)
  assert.ok(layout.docOverflow <= 1)
  assert.ok(layout.stageOverflow <= 1)
  assert.ok(layout.frameWidth <= layout.stageWidth + 1)

  await viewer.locator('.pptx-outline-toggle').click()
  await viewer.locator('.pptx-stage').evaluate(el => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  assert.equal(await viewer.locator('.pptx-outline').isHidden(), true)
  const closed = await viewer.evaluate(el => {
    const stage = el.querySelector('.pptx-stage')
    const frameEl = el.querySelector('.pptx-frame')
    return {
      viewOverflow: el.scrollWidth - el.clientWidth,
      stageOverflow: stage.scrollWidth - stage.clientWidth,
      frameWidth: frameEl.getBoundingClientRect().width,
      stageWidth: stage.clientWidth,
    }
  })
  assert.ok(closed.viewOverflow <= 1)
  assert.ok(closed.stageOverflow <= 1)
  assert.ok(closed.frameWidth <= closed.stageWidth + 1)

  await frame.locator('html').evaluate(el => { el.dataset.theme = 'dark' })
  assert.equal(await viewer.locator('.pptx-stage').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(24, 24, 23)')
  assert.equal(await viewer.locator('.pptx-bar').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(24, 24, 23)')
  await frame.locator('html').evaluate(el => { el.dataset.theme = 'light' })
  assert.equal(await viewer.locator('.pptx-stage').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(250, 250, 249)')
})

test('pptx · 空白页、缺失页、损坏页与无版式回退', async t => {
  const blank = slideXml('', '空白页')
  const bad = `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld></p:sld>`
  const simple = slideXml(`
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"/><a:t>无版式标题</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1600"/><a:t>回退正文</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="无坐标形状"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400"/><a:t>缺失坐标形状</a:t></a:r></a:p></p:txBody>
    </p:sp>`, '无布局页')
  const entries = {
    'ppt/presentation.xml': presentationXml(['rId1', 'rId2', 'rId3', 'rId4']),
    'ppt/_rels/presentation.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/slide`, target: 'slides/slideBlank.xml' },
      { id: 'rId3', type: `${RT}/slide`, target: 'slides/slideBad.xml' },
      { id: 'rId4', type: `${RT}/slide`, target: 'slides/slideSimple.xml' },
    ]),
    'ppt/slides/slideBlank.xml': blank,
    'ppt/slides/slideBad.xml': bad,
    'ppt/slides/slideSimple.xml': simple,
  }
  const frame = await withPptx(t, entries)
  const viewer = frame.locator('#viewer')
  const outlineTitles = await viewer.locator('.pptx-outline-title').allTextContents()
  assert.deepEqual(outlineTitles, ['空白页', '第 2 页', '第 3 页', '无版式标题'])
  assert.equal(await viewer.locator('.pptx-outline-error').count(), 2)
  assert.equal(await viewer.locator('.pptx-empty-note').textContent(), '此页没有可显示的内容。')

  await viewer.locator('.pptx-outline-item').nth(1).click()
  assert.equal(await viewer.locator('.pptx-slide-error').getAttribute('role'), 'alert')
  assert.equal(await viewer.locator('.pptx-slide-error h2').textContent(), '第 2 页无法读取')
  assert.ok((await viewer.locator('.pptx-slide-error-msg').textContent()).includes('幻灯片文件缺失'))
  assert.ok((await viewer.locator('.pptx-slide-error-hint').textContent()).includes('上一页、下一页或缩略图'))

  await frame.getByRole('button', { name: '下一页' }).click()
  assert.equal(await viewer.locator('.pptx-slide-error h2').textContent(), '第 3 页无法读取')
  assert.ok((await viewer.locator('.pptx-slide-error-msg').textContent()).length > 0)

  await viewer.locator('.pptx-outline-item').nth(3).click()
  const fallbackTitle = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '无版式标题' }).evaluate(el => {
    const s = getComputedStyle(el)
    return { left: parseFloat(s.left), top: parseFloat(s.top), width: parseFloat(s.width), height: parseFloat(s.height) }
  })
  near(fallbackTitle.left, 0.08 * 1280)
  near(fallbackTitle.top, 0.08 * 720)
  near(fallbackTitle.width, 0.84 * 1280)
  near(fallbackTitle.height, 0.16 * 720)
  const fallbackBody = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '回退正文' }).evaluate(el => {
    const s = getComputedStyle(el)
    return { left: parseFloat(s.left), top: parseFloat(s.top), height: parseFloat(s.height) }
  })
  near(fallbackBody.left, 0.08 * 1280)
  near(fallbackBody.top, 0.30 * 720)
  near(fallbackBody.height, 0.58 * 720)
  const flowShape = await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '缺失坐标形状' }).evaluate(el => {
    const s = getComputedStyle(el)
    return { left: parseFloat(s.left), top: parseFloat(s.top), visible: s.display !== 'none' }
  })
  near(flowShape.left, 0.07 * 1280)
  near(flowShape.top, 0.10 * 720)
  assert.equal(flowShape.visible, true)
})

test('pptx · 空演示文稿显示可理解的空态', async t => {
  const entries = {
    'ppt/presentation.xml': presentationXml([]),
    'ppt/_rels/presentation.xml.rels': relsXml([]),
  }
  const frame = await withPptx(t, entries)
  const viewer = frame.locator('#viewer')
  assert.equal(await viewer.locator('.pptx-empty-state').isVisible(), true)
  assert.ok((await viewer.locator('.pptx-empty-state').innerText()).includes('此演示文稿没有幻灯片'))
  assert.equal(await frame.getByRole('button', { name: '上一页' }).isDisabled(), true)
  assert.equal(await frame.getByRole('button', { name: '下一页' }).isDisabled(), true)
  assert.equal(await viewer.locator('.pptx-page-input').isDisabled(), true)
  assert.equal(await viewer.locator('.pptx-outline-toggle').isDisabled(), true)
  assert.equal(await viewer.locator('.pptx-outline').isHidden(), true)
})

test('pptx · 恶意文本、外部图片、越界坐标、表格合并边界与长文本', async t => {
  const longText = '这是一段用于检查长文本换行、完整显示与逐页大纲摘要的正文。'.repeat(120)
  const malicious = '<img src=x onerror=alert(1)> javascript:alert(1)'
  const slide = slideXml(`
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"/><a:t>${esc(malicious)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Grid"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1200"/><a:t>${esc(longText)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="越界"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="9999999999999" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400"/><a:t>越界坐标</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:pic>
      <p:nvPicPr><p:cNvPr id="5" name="路径图" descr="路径图片"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
      <p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
      <p:spPr><a:xfrm><a:off x="5486400" y="1600200"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
    </p:pic>
    <p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="6" name="合并表"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm><a:off x="609600" y="3200400"/><a:ext cx="5486400" cy="1371600"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
        <a:tbl><a:tblGrid><a:gridCol w="2743200"/><a:gridCol w="2743200"/></a:tblGrid>
          <a:tr h="685800"><a:tc rowSpan="999999" gridSpan="9999">
            <a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400"/><a:t>合并测试</a:t></a:r></a:p></a:txBody><a:tcPr/>
          </a:tc></a:tr>
          <a:tr h="685800"><a:tc hMerge="1">
            <a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="1400"/><a:t>应忽略的续格</a:t></a:r></a:p></a:txBody><a:tcPr/>
          </a:tc></a:tr>
        </a:tbl>
      </a:graphicData></a:graphic>
    </p:graphicFrame>`, '安全页')
  const entries = {
    'ppt/presentation.xml': presentationXml(['rId1']),
    'ppt/_rels/presentation.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/slide`, target: 'slides/slide1.xml' },
    ]),
    'ppt/slides/slide1.xml': slide,
    'ppt/slides/_rels/slide1.xml.rels': relsXml([
      { id: 'rId1', type: `${RT}/image`, target: '../../../../etc/passwd' },
    ]),
  }
  const frame = await withPptx(t, entries)
  const viewer = frame.locator('#viewer')
  const dialogs = []
  frame.page().on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss() })

  const text = await viewer.innerText()
  assert.ok(text.includes(malicious))
  assert.equal(await viewer.locator('script, a').count(), 0)
  assert.equal(await viewer.locator('img').count(), 0)
  assert.equal(await viewer.locator('.pptx-stage .pptx-pic-missing').textContent(), '图片无法显示')
  const longRun = await viewer.locator('.pptx-stage .pptx-r').filter({ hasText: '这是一段用于检查长文本换行' }).textContent()
  assert.equal(longRun.length, longText.length)
  assert.equal(await viewer.locator('.pptx-stage .pptx-canvas > .pptx-shape').filter({ hasText: '越界坐标' }).count(), 1)
  const longOutlineLine = await viewer.locator('.pptx-outline-line').filter({ hasText: '这是一段用于检查长文本换行' }).textContent()
  assert.ok(longOutlineLine.length <= 500)
  assert.ok(longOutlineLine.endsWith('…'))

  const table = viewer.locator('.pptx-stage table.pptx-table')
  assert.equal(await table.count(), 1)
  const firstCell = table.locator('tbody tr').nth(0).locator('td').nth(0)
  assert.equal(await firstCell.textContent(), '合并测试')
  assert.equal(await firstCell.getAttribute('colspan'), '2')
  assert.equal(await firstCell.getAttribute('rowspan'), '2')
  assert.ok(!(await viewer.innerText()).includes('应忽略的续格'))
  assert.equal(dialogs.length, 0)
})

test('pptx · 畸形演示文稿给出可恢复错误态', async t => {
  const entries = {
    'ppt/presentation.xml': `<p:pptx xmlns:p="${P}"/>`,
  }
  const frame = await withPptx(t, entries)
  const error = frame.locator('.office-error')
  assert.equal(await error.isVisible(), true)
  assert.equal(await error.getAttribute('role'), 'alert')
  assert.ok((await error.innerText()).includes('演示文稿结构无效，无法预览。'))
  assert.equal(await error.getByRole('button', { name: '重新读取' }).isVisible(), true)
})

test('pptx · 缩略图与画布保持相同比例和坐标，网格选页返回单页', async t => {
  const frame = await withPptx(t)
  const items = frame.locator('.pptx-outline-item')
  const thumb = items.first().locator('.pptx-thumb')
  await thumb.locator('.pptx-canvas').waitFor()
  const geometry = el => {
    const box = el.getBoundingClientRect()
    const shape = el.querySelector('.pptx-shape').getBoundingClientRect()
    return [box.width / box.height, (shape.left - box.left) / box.width,
      (shape.top - box.top) / box.height, shape.width / box.width, shape.height / box.height]
  }
  const ref = await frame.locator('.pptx-frame').evaluate(geometry)
  const compare = async () => {
    await thumb.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const actual = await thumb.evaluate(geometry)
    actual.forEach((n, i) => near(n, ref[i], 0.002))
  }
  await compare()
  const grid = frame.getByRole('button', { name: '网格总览' })
  await grid.click()
  assert.equal(await frame.locator('.pptx-stage').isHidden(), true)
  await compare()
  assert.equal(await items.nth(1).locator('img').count(), 1)
  await frame.page().keyboard.press('ArrowRight')
  assert.equal(await items.nth(1).evaluate(el => el === document.activeElement), true)
  await items.nth(1).click()
  assert.equal(await grid.getAttribute('aria-pressed'), 'false')
  assert.equal(await items.nth(1).getAttribute('aria-current'), 'true')
  assert.equal(await frame.locator('.pptx-page-input').inputValue(), '2')
  assert.equal(await frame.locator('.pptx-stage table').isVisible(), true)
})

test('pptx · 窄屏总览能完整显示十张宽屏幻灯片和页码，选末页后收起缩略图', async t => {
  const ids = Array.from({ length: 10 }, (_, i) => 'rId' + (i + 1))
  const entries = {
    'ppt/presentation.xml': presentationXml(ids),
    'ppt/_rels/presentation.xml.rels': relsXml(ids.map((id, i) => ({
      id, type: RT + '/slide', target: 'slides/slide' + (i + 1) + '.xml',
    }))),
  }
  ids.forEach((_, i) => {
    entries['ppt/slides/slide' + (i + 1) + '.xml'] = simpleSlide('标题 ' + (i + 1), '正文')
  })
  const frame = await withPptx(t, entries, { width: 320, height: 620 })
  await frame.getByRole('button', { name: '网格总览' }).click()
  const overview = frame.locator('.pptx-outline')
  const last = overview.locator('.pptx-outline-item').last()
  await last.locator('.pptx-canvas').waitFor()
  assert.ok(await overview.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth))
  await last.click()
  assert.equal(await overview.isHidden(), true)
  assert.equal(await frame.locator('.pptx-page-input').inputValue(), '10')
  assert.match(await frame.locator('.pptx-stage').innerText(), /标题 10/)
})

test('pptx · 手动缩放跨页保留，适应窗口后随分屏宽度调整', async t => {
  const frame = await withPptx(t)
  const button = name => frame.getByRole('button', { name, exact: true })
  const width = () => frame.locator('.pptx-frame').evaluate(el => el.getBoundingClientRect().width)
  const initial = await width()
  await button('放大').click()
  await frame.waitForFunction(w => document.querySelector('.pptx-frame').getBoundingClientRect().width > w, initial)
  assert.equal(await button('适应窗口').getAttribute('aria-pressed'), 'false')
  const larger = await width()
  await button('下一页').click()
  near(await width(), larger)
  await button('缩小').click()
  await frame.waitForFunction(w => document.querySelector('.pptx-frame').getBoundingClientRect().width < w, larger)
  await frame.page().setViewportSize({ width: 360, height: 500 })
  assert.ok(await width() > 360)
  await button('适应窗口').click()
  await frame.waitForFunction(() => document.querySelector('.pptx-frame').offsetWidth <= innerWidth)
  assert.equal(await button('适应窗口').getAttribute('aria-pressed'), 'true')
  assert.equal(await frame.locator('.pptx-outline').isHidden(), true)
  assert.ok(await frame.locator('.pptx-stage').evaluate(el => el.scrollWidth <= el.clientWidth))
})

test('pptx · 网格中选页后直接放映或按 Esc 返回，页码和实际画面保持一致', async t => {
  const frame = await withPptx(t)
  const page = frame.page()
  const grid = frame.getByRole('button', { name: '网格总览' })
  const stage = frame.locator('.pptx-stage')
  await grid.click()
  await page.keyboard.press('ArrowRight')
  await frame.getByRole('button', { name: '演示模式' }).click()
  assert.equal(await stage.locator('table').isVisible(), true)
  assert.equal(await frame.locator('.pptx-page-input').inputValue(), '2')
  await page.keyboard.press('Escape')
  await grid.click()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Escape')
  assert.equal(await stage.locator('table').count(), 0)
  assert.match(await stage.innerText(), /产品季度回顾/)
  assert.equal(await frame.locator('.pptx-page-input').inputValue(), '1')
})

test('pptx · 沙箱面板内演示从当前页开始，按键、点击、退出和恢复缩放', async t => {
  const frame = await withPptx(t)
  const page = frame.page()
  const input = frame.locator('.pptx-page-input')
  await frame.getByRole('button', { name: '下一页' }).click()
  await frame.getByRole('button', { name: '放大' }).click()
  const scale = await frame.locator('.pptx-percent').textContent()
  await frame.getByRole('button', { name: '演示模式' }).click()
  assert.equal(await input.inputValue(), '2')
  assert.equal(await frame.locator('.pptx-bar').isHidden(), true)
  assert.equal(await frame.locator('.pptx-outline').isHidden(), true)
  for (const [key, expected] of [['ArrowLeft', '1'], ['ArrowRight', '2'], ['PageUp', '1'],
    ['PageDown', '2'], ['ArrowLeft', '1'], ['Space', '2'], ['PageUp', '1']]) {
    await page.keyboard.press(key)
    assert.equal(await input.inputValue(), expected)
  }
  await frame.locator('.pptx-stage').click()
  assert.equal(await input.inputValue(), '2')
  await page.keyboard.press('Escape')
  await frame.locator('.pptx-bar').waitFor()
  assert.equal(await frame.locator('.pptx-outline').isVisible(), true)
  await frame.waitForFunction(value => document.querySelector('.pptx-percent').textContent === value, scale)
})

test('pptx · 允许全屏的容器中进入原生全屏，浏览器退出时同步还原工具栏', async t => {
  const frame = await withPptx(t)
  // Reload the same opaque sandbox with explicit delegation from the test parent.
  await Promise.all([
    frame.waitForNavigation(),
    frame.page().locator('iframe').evaluate(el => {
      el.allow = 'fullscreen *'
      el.src = el.src
    }),
  ])
  await frame.getByRole('button', { name: '演示模式' }).click()
  await frame.waitForFunction(() => !!document.fullscreenElement)
  await frame.evaluate(() => document.exitFullscreen())
  await frame.locator('.pptx-bar').waitFor()
  assert.equal(await frame.locator('.pptx-page-input').inputValue(), '1')
})

test('pptx · 备注按关系定位，排除页码和外部目标，折叠与演示不泄露正文', async t => {
  const entries = mainEntries({ notes: true })
  const shape = (id, type, paragraphs) => `<p:sp>
    <p:nvSpPr><p:cNvPr id="${id}" name="Placeholder"/><p:cNvSpPr/><p:nvPr>
      <p:ph type="${type}" idx="${id}"/></p:nvPr></p:nvSpPr><p:spPr/>
    <p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`
  entries['ppt/notesSlides/notesSlide7.xml'] = `<p:notes xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}">
    <p:cSld><p:spTree>${treeOpen(
      shape(3, 'body', '<a:p><a:r><a:t>第一</a:t></a:r><a:r><a:t>段</a:t></a:r><a:br/>' +
        '<a:r><a:t>&lt;img&gt;</a:t></a:r></a:p><a:p><a:r><a:t>第二段</a:t></a:r></a:p>') +
      shape(4, 'sldNum', '<a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p>'))}
    </p:spTree></p:cSld></p:notes>`
  const frame = await withPptx(t, entries)
  const notes = frame.locator('.pptx-notes')
  const body = notes.locator('.pptx-notes-text')
  assert.equal(await body.isHidden(), true)
  await notes.locator('summary').click()
  await body.waitFor()
  assert.equal(await body.innerText(), '第一段\n<img>\n第二段')
  assert.equal(await body.locator('img').count(), 0)
  await frame.getByRole('button', { name: '演示模式' }).click()
  assert.equal(await notes.isHidden(), true)
  await frame.page().keyboard.press('Escape')
  assert.equal(await body.isVisible(), true)
  await frame.getByRole('button', { name: '下一页' }).click()
  assert.equal(await notes.isHidden(), true)
})
