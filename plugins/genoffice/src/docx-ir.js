// Parse WordprocessingML into a small IR and paginate explicit page breaks.

import {
  attr, elementChildren, childNamed, isOn, intAttr, clamp,
  extractPPr, mergePPr, extractTableProps, extractCellProps,
  borderToCss, normalizeHex, mergeRunProps, runPropsToCss,
} from './docx-model.js'

const PAGE_EMU = 9525

function findDescendant(el, names) {
  for (const child of elementChildren(el)) {
    if (names.includes(child.localName)) return child
    const hit = findDescendant(child, names)
    if (hit) return hit
  }
  return null
}

function fieldName(instr) {
  const token = String(instr || '').trim().split(/\s+/)[0]?.toUpperCase() || ''
  return token === 'PAGE' || token === 'NUMPAGES' ? token : ''
}

function inlinePlainText(nodes) {
  let out = ''
  for (const node of nodes || []) {
    if (node.type === 'text') out += node.text
    else if (node.type === 'rev' || node.type === 'link') out += inlinePlainText(node.children)
    else if (node.type === 'tab') out += ' '
    else if (node.type === 'break') out += '\n'
    else if (node.type === 'image') out += '[图片]'
    else if (node.type === 'field') out += node.name === 'PAGE' ? '[页码]' : '[总页数]'
  }
  return out
}

function hasRenderable(nodes) {
  for (const node of nodes || []) {
    if (node.type === 'text' || node.type === 'tab' || node.type === 'break' ||
        node.type === 'image' || node.type === 'field') return true
    if ((node.type === 'rev' || node.type === 'link') && hasRenderable(node.children)) return true
  }
  return false
}

function resolveFields(nodes) {
  const output = []
  const stack = []
  const deliver = node => {
    if (stack.length) {
      const top = stack[stack.length - 1]
      if (top.phase === 'result') top.result.push(node)
    } else output.push(node)
  }
  const close = frame => {
    const name = fieldName(frame.instr)
    return name ? [{ type: 'field', name }] : frame.result
  }
  for (const node of nodes) {
    if (node.type === 'fieldChar') {
      if (node.kind === 'begin') stack.push({ instr: '', phase: 'instr', result: [] })
      else if (node.kind === 'separate') {
        const top = stack[stack.length - 1]
        if (top) top.phase = 'result'
      } else if (node.kind === 'end') {
        const frame = stack.pop()
        if (!frame) continue
        const value = close(frame)
        if (stack.length) {
          const parent = stack[stack.length - 1]
          if (parent.phase === 'result') parent.result.push(...value)
        } else output.push(...value)
      }
    } else if (node.type === 'fieldInstr') {
      const top = stack[stack.length - 1]
      if (top && top.phase === 'instr') top.instr += node.text
    } else deliver(node)
  }
  while (stack.length) {
    const frame = stack.pop()
    const value = close(frame)
    if (stack.length) {
      const parent = stack[stack.length - 1]
      if (parent.phase === 'result') parent.result.push(...value)
    } else output.push(...value)
  }
  return output
}

function mergeBorders(base, extra) {
  if (!extra) return base
  return { ...(base || {}), ...extra }
}

function mergeCellProps(base, extra) {
  if (!extra) return base
  const result = { ...base }
  if (extra.borders) result.borders = mergeBorders(result.borders, extra.borders)
  if (extra.margins) result.margins = { ...(result.margins || {}), ...extra.margins }
  if (extra.shd) result.shd = { ...extra.shd }
  for (const key of ['width', 'gridSpan', 'vMerge', 'hMerge', 'vAlign']) {
    if (extra[key] !== undefined) result[key] = extra[key]
  }
  return result
}

function mergeTableProps(base, extra) {
  if (!extra) return base
  const result = { ...base }
  if (extra.borders) result.borders = mergeBorders(result.borders, extra.borders)
  if (extra.cellMar) result.cellMar = { ...(result.cellMar || {}), ...extra.cellMar }
  for (const key of ['tblStyle', 'width', 'jc', 'ind', 'layout', 'shd']) {
    if (extra[key] !== undefined) result[key] = extra[key]
  }
  return result
}

function mergeConditionProps(base, extra) {
  if (!extra) return base
  return {
    pPr: mergePPr(base.pPr, extra.pPr),
    rPr: mergeRunProps(base.rPr, extra.rPr),
    tcPr: mergeCellProps(base.tcPr || {}, extra.tcPr || {}),
  }
}

export function buildDocxModel({ pkg, doc, styleBook, numbering, comments }) {
  const parser = createParser({ pkg, doc, styleBook, numbering, comments })
  const sections = parser.parseDocument()
  const pages = paginate(sections)
  pages.forEach((page, index) => {
    page.pageNo = index + 1
  })
  for (const page of pages) page.totalPages = pages.length
  return {
    pages,
    revisions: parser.revisions,
    referencedComments: parser.referencedComments,
    parser,
  }
}

function createParser({ pkg, doc, styleBook, numbering }) {
  const revisions = []
  const referencedComments = new Set()
  const headerCache = new Map()
  const commentCache = new Map()

  function makeContext(overrides = {}) {
    return {
      partPath: 'word/document.xml',
      collect: true,
      noComments: false,
      editable: true,
      locked: false,
      cellExtra: { pPr: {}, rPr: {} },
      tableDepth: 0,
      cursor: numbering.createCursor(),
      ...overrides,
    }
  }

  function parseSection(sectPrEl) {
    const info = {
      pageWidth: 12240, pageHeight: 15840,
      marginTop: 1440, marginRight: 1440, marginBottom: 1440, marginLeft: 1440,
      header: 720, footer: 720, gutter: 0,
      titlePg: false, type: 'nextPage', headers: { default: null, first: null },
      footers: { default: null, first: null },
    }
    if (sectPrEl) {
      for (const child of elementChildren(sectPrEl)) {
        switch (child.localName) {
          case 'pgSz':
            info.pageWidth = intAttr(child, 'w', 12240, 3000, 32000)
            info.pageHeight = intAttr(child, 'h', 15840, 3000, 45000)
            break
          case 'pgMar':
            info.marginTop = intAttr(child, 'top', 1440, 0, 6000)
            info.marginRight = intAttr(child, 'right', 1440, 0, 6000)
            info.marginBottom = intAttr(child, 'bottom', 1440, 0, 6000)
            info.marginLeft = intAttr(child, 'left', 1440, 0, 6000)
            info.header = intAttr(child, 'header', 720, 0, 3000)
            info.footer = intAttr(child, 'footer', 720, 0, 3000)
            info.gutter = intAttr(child, 'gutter', 0, 0, 2000)
            break
          case 'titlePg': info.titlePg = isOn(child); break
          case 'type': info.type = attr(child, 'val') || 'nextPage'; break
          case 'headerReference':
          case 'footerReference': {
            const type = attr(child, 'type') === 'first' ? 'first' : 'default'
            const rid = attr(child, 'id')
            const path = rid ? pkg.related('word/document.xml', rid) : null
            if (!path) break
            const target = child.localName === 'headerReference' ? info.headers : info.footers
            if (!target[type]) target[type] = path
            break
          }
          default: break
        }
      }
    }
    const maxX = Math.max(0, info.pageWidth - 720)
    info.marginLeft = clamp(info.marginLeft, 0, maxX)
    info.marginRight = clamp(info.marginRight, 0, maxX)
    if (info.marginLeft + info.marginRight > maxX) {
      info.marginRight = Math.max(0, maxX - info.marginLeft)
      if (info.marginLeft + info.marginRight > maxX) info.marginLeft = Math.max(0, maxX - info.marginRight)
    }
    const maxY = Math.max(0, info.pageHeight - 720)
    info.marginTop = clamp(info.marginTop, 0, maxY)
    info.marginBottom = clamp(info.marginBottom, 0, maxY)
    if (info.marginTop + info.marginBottom > maxY) {
      info.marginBottom = Math.max(0, maxY - info.marginTop)
      if (info.marginTop + info.marginBottom > maxY) info.marginTop = Math.max(0, maxY - info.marginBottom)
    }
    return info
  }

  function parseDocument() {
    const root = doc.documentElement
    if (!root || root.localName !== 'document') {
      throw new Error('Word 文档正文结构无效，无法预览。')
    }
    const body = childNamed(root, 'body')
    if (!body) throw new Error('Word 文档缺少正文内容，无法预览。')
    const ctx = makeContext()
    const sections = []
    let blocks = []
    let finished = false

    const finish = sectPrEl => {
      sections.push({ sect: parseSection(sectPrEl), blocks })
      blocks = []
    }

    for (const child of elementChildren(body)) {
      const name = child.localName
      if (name === 'sectPr') {
        finish(child)
        finished = true
        continue
      }
      const parsed = parseBlock(child, ctx)
      if (parsed) blocks.push(parsed.block)
      if (parsed?.sectPrEl) finish(parsed.sectPrEl)
    }
    if (blocks.length || !sections.length) finish(null)
    else if (!finished && sections.length) {
      // final body-level sectPr already closed the last section
    }
    return sections
  }

  function parseBlock(el, ctx) {
    const name = el.localName
    if (name === 'p') return parseParagraph(el, ctx)
    if (name === 'tbl') return { block: parseTable(el, ctx), sectPrEl: null }
    if (name === 'sdt') {
      const content = childNamed(el, 'sdtContent')
      if (!content) return null
      return { block: parseBlockGroup(content, ctx), sectPrEl: null }
    }
    if (name === 'sdtContent') return { block: parseBlockGroup(el, ctx), sectPrEl: null }
    if (name === 'customXml' || name === 'ins' || name === 'del' || name === 'moveFrom' || name === 'moveTo') {
      const group = parseBlockGroup(el, ctx)
      return group ? { block: group, sectPrEl: null } : null
    }
    return null
  }

  function parseBlockGroup(container, ctx) {
    const list = []
    for (const child of elementChildren(container)) {
      const parsed = parseBlock(child, ctx)
      if (!parsed) continue
      pushBlocks(list, parsed.block)
    }
    if (!list.length) return null
    return list.length === 1 ? list[0] : { type: 'group', blocks: list }
  }

  function pushBlocks(list, block) {
    if (!block) return
    if (block.type === 'group') for (const item of block.blocks) list.push(item)
    else list.push(block)
  }

  function parseInlineContainer(el, ictx) {
    const nodes = []
    for (const child of elementChildren(el)) {
      const name = child.localName
      if (name === 'pPr' || name === 'rPr' || name === 'sectPr' || name === 'tcPr' || name === 'trPr') continue
      if (name === 'r') {
        nodes.push(...parseRun(child, ictx))
      } else if (name === 'ins' || name === 'moveTo' || name === 'del' || name === 'moveFrom') {
        const change = name === 'ins' || name === 'moveTo' ? 'insert' : 'delete'
        const author = attr(child, 'author') || '未知作者'
        const date = attr(child, 'date') || ''
        const id = attr(child, 'id') || ''
        const children = parseInlineContainer(child, {
          ...ictx,
          change,
          revision: { change, author, date, id },
          locked: ictx.locked || ictx.change !== 'normal',
        })
        if (!children.length) continue
        if (ictx.collect) {
          const entry = {
            id, change, author, date,
            text: inlinePlainText(children),
          }
          revisions.push(entry)
          nodes.push({ type: 'rev', change, author, date, id, children })
        } else {
          nodes.push({ type: 'rev', change, author, date, id, children })
        }
      } else if (name === 'hyperlink') {
        const children = parseInlineContainer(child, { ...ictx, locked: true })
        if (children.length) nodes.push({ type: 'link', children })
      } else if (name === 'fldSimple') {
        const instr = attr(child, 'instr') || ''
        const nameField = fieldName(instr)
        if (nameField) nodes.push({ type: 'field', name: nameField })
        else nodes.push(...parseInlineContainer(child, ictx))
      } else if (name === 'commentRangeStart' || name === 'commentRangeEnd') {
        if (ictx.noComments) continue
        const id = attr(child, 'id')
        if (id == null || id === '') continue
        referencedComments.add(String(id))
        nodes.push({ type: name === 'commentRangeStart' ? 'commentStart' : 'commentEnd', id: String(id) })
      } else if (name === 'sdt' || name === 'sdtContent' || name === 'smartTag' || name === 'customXml') {
        const target = name === 'sdt' ? childNamed(child, 'sdtContent') : child
        if (target) nodes.push(...parseInlineContainer(target, ictx))
      } else if (name === 'AlternateContent') {
        const target = childNamed(child, 'Choice') || childNamed(child, 'Fallback')
        if (target) nodes.push(...parseInlineContainer(target, ictx))
      }
    }
    return resolveFields(nodes)
  }

  function parseRun(run, ictx) {
    const rPr = childNamed(run, 'rPr')
    const rStyleEl = rPr ? childNamed(rPr, 'rStyle') : null
    const rStyleId = rStyleEl ? attr(rStyleEl, 'val') || '' : ''
    const props = styleBook.resolveRPr(ictx.pStyleId, rStyleId, rPr, ictx.extraRPr)
    const { css, docColor } = runPropsToCss(props, styleBook.theme)
    const nodes = []
    const baseKind = ictx.revision
      ? (ictx.change === 'delete' ? 'del' : 'ins')
      : (ictx.locked ? 'locked' : 'normal')

    const pushText = (text, tEl, kind) => {
      if (!text) return
      const binding = tEl ? { tEl, runEl: run, kind } : null
      nodes.push({ type: 'text', text, css, docColor, binding })
    }

    for (const child of elementChildren(run)) {
      const name = child.localName
      if (name === 'rPr') continue
      if (name === 't' || name === 'delText') {
        const kind = name === 'delText' ? 'del' : (ictx.change === 'delete' ? 'del' : baseKind)
        pushText(child.textContent || '', child, kind)
      } else if (name === 'tab') {
        nodes.push({ type: 'tab', css })
      } else if (name === 'br' || name === 'cr') {
        const type = name === 'br' ? attr(child, 'type') : ''
        const kind = type === 'page' || type === 'column' ? 'page' : 'line'
        nodes.push({ type: 'break', kind })
      } else if (name === 'lastRenderedPageBreak') {
        nodes.push({ type: 'break', kind: 'page' })
      } else if (name === 'noBreakHyphen') {
        pushText('\u2011', null, 'locked')
      } else if (name === 'softHyphen') {
        pushText('\u00AD', null, 'locked')
      } else if (name === 'sym') {
        const raw = attr(child, 'char') || ''
        const code = Number.parseInt(raw, 16)
        if (Number.isInteger(code) && code > 31 && code !== 0x7f && code <= 0x10ffff) {
          let char = ''
          try { char = String.fromCodePoint(code) } catch { char = '' }
          if (char) pushText(char, null, 'locked')
        }
      } else if (name === 'drawing') {
        const image = parseDrawing(child, ictx)
        if (image) nodes.push(image)
      } else if (name === 'pict') {
        const image = parsePict(child, ictx)
        if (image) nodes.push(image)
      } else if (name === 'commentReference') {
        if (ictx.noComments) continue
        const id = attr(child, 'id')
        if (id == null || id === '') continue
        referencedComments.add(String(id))
        nodes.push({ type: 'commentRef', id: String(id) })
      } else if (name === 'fldChar') {
        const kind = attr(child, 'fldCharType') || ''
        if (kind === 'begin' || kind === 'separate' || kind === 'end') {
          nodes.push({ type: 'fieldChar', kind })
        }
      } else if (name === 'instrText') {
        nodes.push({ type: 'fieldInstr', text: child.textContent || '' })
      } else if (name === 'footnoteReference' || name === 'endnoteReference') {
        const id = (attr(child, 'id') || '').replace(/[^0-9]/g, '').slice(0, 6)
        if (id) nodes.push({
          type: 'text', text: `[${id}]`, binding: null,
          css: { fontSize: '0.72em', verticalAlign: 'super' }, docColor: null,
        })
      }
    }
    return nodes
  }

  function parseDrawing(drawing, ictx) {
    const holder = elementChildren(drawing).find(child => child.localName === 'inline' || child.localName === 'anchor')
    if (!holder) return null
    const extent = findDescendant(holder, ['extent'])
    let width = 240
    let height = 160
    if (extent) {
      const cx = Number(attr(extent, 'cx'))
      const cy = Number(attr(extent, 'cy'))
      if (Number.isFinite(cx) && Number.isFinite(cy) && cx > 0 && cy > 0) {
        width = clamp(cx / PAGE_EMU, 8, 2400)
        height = clamp(cy / PAGE_EMU, 8, 3000)
      }
    }
    const docPr = findDescendant(holder, ['docPr'])
    const rawAlt = (docPr && (attr(docPr, 'descr') || attr(docPr, 'name'))) || '文档图片'
    const alt = String(rawAlt).replace(/[\u0000-\u001f]/g, ' ').slice(0, 240) || '文档图片'
    const blip = findDescendant(holder, ['blip'])
    const rid = blip ? (attr(blip, 'embed') || attr(blip, 'link')) : null
    const target = rid ? pkg.related(ictx.partPath, rid) : null
    const src = target ? pkg.image(target) : null
    const block = holder.localName === 'anchor'
    if (!src) return { type: 'image', missing: true, alt, width, height, block }
    return { type: 'image', src, alt, width, height, block }
  }

  function parsePict(pict, ictx) {
    const imageData = findDescendant(pict, ['imagedata'])
    if (!imageData) return null
    const rid = attr(imageData, 'id') || attr(imageData, 'embed') || ''
    const target = rid ? pkg.related(ictx.partPath, rid) : null
    const src = target ? pkg.image(target) : null
    const shape = findDescendant(pict, ['shape'])
    const styleText = (shape && attr(shape, 'style')) || ''
    const extract = unit => {
      const match = styleText.match(new RegExp(unit + '\\s*:\\s*([\\d.]+)\\s*(pt|px|in)', 'i'))
      if (!match) return null
      const value = Number(match[1])
      if (!Number.isFinite(value)) return null
      if (/pt/i.test(match[2])) return clamp(value * 4 / 3, 8, 2400)
      if (/in/i.test(match[2])) return clamp(value * 96, 8, 2400)
      return clamp(value, 8, 2400)
    }
    const width = extract('width') || 200
    const height = extract('height') || 150
    const alt = String((shape && (attr(shape, 'alt') || attr(shape, 'title'))) || '文档图片').slice(0, 240)
    if (!src) return { type: 'image', missing: true, alt, width, height, block: false }
    return { type: 'image', src, alt, width, height, block: false }
  }

  function parseParagraph(p, ctx) {
    const pPrEl = childNamed(p, 'pPr')
    const sectPrEl = pPrEl ? childNamed(pPrEl, 'sectPr') : null
    const directPPr = extractPPr(pPrEl)
    const resolved = styleBook.resolvePPr(directPPr.pStyle, pPrEl)
    const cellPPr = ctx.cellExtra?.pPr || null
    const pPr = mergePPr(resolved.props, cellPPr, directPPr)
    const numPr = pPr.numPr
    const listInfo = numPr && numPr.numId
      ? ctx.cursor.resolve(numPr.numId, clamp(numPr.ilvl ?? 0, 0, 8))
      : null
    const marker = listInfo ? listInfo.marker : null
    const list = !!listInfo
    const ind = { ...(listInfo?.levelPPr?.ind || {}), ...(pPr.ind || {}) }

    const ictx = {
      partPath: ctx.partPath,
      collect: ctx.collect,
      noComments: ctx.noComments,
      editable: ctx.editable,
      pStyleId: resolved.styleId,
      extraRPr: ctx.cellExtra?.rPr || null,
      locked: ctx.locked,
      change: 'normal',
      revision: null,
    }
    const runs = parseInlineContainer(p, ictx)
    const heading = detectHeading(pPr, resolved)
    const layout = paragraphLayout(pPr, ind, list, listInfo)
    const rPrEl = pPrEl ? childNamed(pPrEl, 'rPr') : null
    const block = {
      type: 'p',
      pXml: p,
      pPr,
      runs,
      css: layout.css,
      marker,
      markerCss: listInfo?.markerCss || null,
      markerDocColor: listInfo?.markerDocColor || null,
      markerWidth: layout.markerWidth,
      markerAlign: listInfo?.jc || 'left',
      list,
      heading,
      empty: !hasRenderable(runs),
      markRPrEl: rPrEl || null,
    }
    return { block, sectPrEl }
  }

  function detectHeading(pPr, resolved) {
    if (pPr.outlineLvl !== undefined) return clamp(pPr.outlineLvl + 1, 1, 6)
    const name = (resolved.styleName || '').toLowerCase()
    const fromName = name.match(/^heading\s*([1-6])$/)
    if (fromName) return Number(fromName[1])
    const fromId = String(resolved.styleId || '').match(/^heading\s*([1-6])$/i)
    if (fromId) return Number(fromId[1])
    return 0
  }

  function paragraphLayout(pPr, ind, list, listInfo) {
    const css = {}
    const jc = String(pPr.jc || '').toLowerCase()
    if (jc === 'center') css.textAlign = 'center'
    else if (jc === 'right' || jc === 'end') css.textAlign = 'right'
    else if (jc === 'both' || jc === 'distribute' || jc === 'justify') css.textAlign = 'justify'
    else if (jc === 'left' || jc === 'start') css.textAlign = 'left'

    const spacing = pPr.spacing || {}
    if (spacing.before !== undefined) css.marginTop = `${Number(clamp(spacing.before / 15, 0, 240).toFixed(2))}px`
    if (spacing.after !== undefined) css.marginBottom = `${Number(clamp(spacing.after / 15, 0, 240).toFixed(2))}px`
    if (spacing.line !== undefined && spacing.line > 0) {
      if (spacing.lineRule === 'exact' || spacing.lineRule === 'atLeast') {
        css.lineHeight = `${Number(clamp(spacing.line / 15, 8, 300).toFixed(2))}px`
      } else {
        css.lineHeight = String(Number(clamp(spacing.line / 240, 0.8, 4).toFixed(2)))
      }
    }

    const leftRaw = ind.left ?? ind.start ?? 0
    const rightRaw = ind.right ?? ind.end ?? 0
    const leftPx = clamp(leftRaw / 15, 0, 1600)
    const rightPx = clamp(rightRaw / 15, 0, 1600)
    const firstLine = ind.firstLine
    const hanging = ind.hanging
    let markerWidth = 0

    if (list) {
      let hang = hanging !== undefined ? hanging : (firstLine !== undefined && firstLine < 0 ? -firstLine : 0)
      let left = leftRaw > 0 ? leftPx : 0
      if (!hang && !left) {
        const level = clamp((listInfo?.levelPPr?.ind?.left || 0) / 15, 0, 1600)
        if (level > 0) left = level
        else hang = 18 * 15
      }
      let hangPx = clamp(Math.abs(hang) / 15, 0, 500)
      if (hangPx < 12) hangPx = 18
      if (left < hangPx) left = hangPx
      markerWidth = hangPx
      css.paddingLeft = `${Number(left.toFixed(2))}px`
      css.textIndent = `-${Number(hangPx.toFixed(2))}px`
      if (rightRaw) css.marginRight = `${Number(rightPx.toFixed(2))}px`
    } else {
      if (leftRaw) css.marginLeft = `${Number(leftPx.toFixed(2))}px`
      if (rightRaw) css.marginRight = `${Number(rightPx.toFixed(2))}px`
      if (firstLine !== undefined) {
        css.textIndent = `${Number(clamp(firstLine / 15, -500, 500).toFixed(2))}px`
      } else if (hanging !== undefined) {
        css.textIndent = `-${Number(clamp(hanging / 15, 0, 500).toFixed(2))}px`
      }
    }

    if (pPr.pBdr) {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        if (!pPr.pBdr[side]) continue
        const key = side[0].toUpperCase() + side.slice(1)
        css['border' + key] = borderToCss(pPr.pBdr[side], 'none')
      }
    }
    const fill = normalizeHex(pPr.shd?.fill)
    if (fill) css.backgroundColor = fill
    return { css, markerWidth }
  }

  function parseTable(tbl, ctx) {
    if ((ctx.tableDepth || 0) > 8) throw new Error('表格嵌套层数过多，无法预览。')
    const tblPrEl = childNamed(tbl, 'tblPr')
    const directTbl = extractTableProps(tblPrEl)
    const styleTbl = styleBook.resolveTable(directTbl.tblStyle)
    const tblProps = mergeTableProps(styleTbl.tbl, directTbl)
    const tableBorders = tblProps.borders || {}
    const tableMargins = tblProps.cellMar || {}

    const gridCols = []
    const grid = childNamed(tbl, 'tblGrid')
    if (grid) {
      for (const col of elementChildren(grid)) {
        if (col.localName !== 'gridCol') continue
        if (gridCols.length >= 64) break
        gridCols.push(intAttr(col, 'w', 0, 0, 30000))
      }
    }

    const trElements = elementChildren(tbl).filter(child => child.localName === 'tr')
    const rowCount = Math.min(trElements.length, 1000)
    const rows = []
    let prevSlots = new Map()
    let maxCols = gridCols.length

    for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
      const tr = trElements[rowIndex]
      const trPr = childNamed(tr, 'trPr')
      const header = !!(trPr && isOn(childNamed(trPr, 'tblHeader')))
      const cellsOut = []
      const slots = new Map()
      let col = 0
      const tcElements = elementChildren(tr).filter(child => child.localName === 'tc')
      for (const tc of tcElements.slice(0, 128)) {
        const tcPrEl = childNamed(tc, 'tcPr')
        const directTc = extractCellProps(tcPrEl)
        const span = clamp(directTc.gridSpan || 1, 1, 64)
        if (directTc.hMerge === 'continue' && cellsOut.length) {
          cellsOut[cellsOut.length - 1].colSpan += span
          col += span
          continue
        }
        if (directTc.vMerge === 'continue') {
          let origin = prevSlots.get(col)
          if (!origin) {
            for (let c = col; c < col + span; c++) {
              if (prevSlots.get(c)) { origin = prevSlots.get(c); break }
            }
          }
          if (origin) {
            origin.rowSpan += 1
            for (let c = col; c < col + span; c++) slots.set(c, origin)
            col += span
            continue
          }
        }

        const condTypes = []
        if (rowIndex === 0) condTypes.push('firstRow')
        if (rowIndex === rowCount - 1 && rowCount > 1) condTypes.push('lastRow')
        if (col === 0) condTypes.push('firstCol')
        let cond = { pPr: {}, rPr: {}, tcPr: {} }
        for (const type of condTypes) {
          const found = styleTbl.conditions.get(type)
          if (found) cond = mergeConditionProps(cond, found)
        }

        let cellProps = mergeCellProps(styleTbl.tc, cond.tcPr)
        cellProps = mergeCellProps(cellProps, directTc)
        const cellExtra = { pPr: cond.pPr, rPr: cond.rPr }
        const blocks = []
        for (const child of elementChildren(tc)) {
          if (child.localName === 'tcPr') continue
          const parsed = parseBlock(child, {
            ...ctx,
            cellExtra,
            tableDepth: (ctx.tableDepth || 0) + 1,
          })
          if (!parsed) continue
          pushBlocks(blocks, parsed.block)
        }

        const cell = buildCell(cellProps, blocks, {
          tableBorders, tableMargins, rowIndex, col, colSpan: span, rowSpan: 1,
        })
        cellsOut.push(cell)
        for (let c = col; c < col + span; c++) slots.set(c, cell)
        col += span
      }
      rows.push({ cells: cellsOut, header, height: 0 })
      prevSlots = slots
      if (col > maxCols) maxCols = col
    }

    const tableWidth = resolveTableWidth(tblProps, gridCols)
    const tableMargin = {}
    const jc = String(tblProps.jc || '').toLowerCase()
    if (jc === 'center') {
      tableMargin.marginLeft = 'auto'
      tableMargin.marginRight = 'auto'
    } else if (jc === 'right' || jc === 'end') {
      tableMargin.marginLeft = 'auto'
    }
    const cols = buildColWidths(gridCols, maxCols)
    return {
      type: 'tbl',
      rows,
      colWidths: cols,
      tableWidth,
      tableMargin,
    }
  }

  function buildCell(cellProps, blocks, { tableBorders, tableMargins, rowIndex, col, colSpan, rowSpan }) {
    const borders = cellProps.borders || {}
    const pick = (side, tableSide) => {
      if (borders[side]) return borders[side]
      if (tableBorders[tableSide]) return tableBorders[tableSide]
      if (tableSide === 'top' || tableSide === 'bottom') return tableBorders.insideH || null
      return tableBorders.insideV || null
    }
    const top = pick('top', 'top')
    const bottom = pick('bottom', 'bottom')
    const left = pick('left', 'left')
    const right = pick('right', 'right')
    const css = {
      borderTop: borderToCss(top, '1px solid var(--hairline)'),
      borderBottom: borderToCss(bottom, '1px solid var(--hairline)'),
      borderLeft: borderToCss(left, '1px solid var(--hairline)'),
      borderRight: borderToCss(right, '1px solid var(--hairline)'),
    }
    const margins = { ...tableMargins, ...(cellProps.margins || {}) }
    for (const side of ['top', 'right', 'bottom', 'left']) {
      if (margins[side] === undefined) continue
      const key = side[0].toUpperCase() + side.slice(1)
      css['padding' + key] = `${Number(clamp(margins[side] / 15, 0, 60).toFixed(2))}px`
    }
    const fill = normalizeHex(cellProps.shd?.fill)
    if (fill) css.backgroundColor = fill
    const valign = String(cellProps.vAlign || '').toLowerCase()
    if (valign === 'center') css.verticalAlign = 'middle'
    else if (valign === 'bottom') css.verticalAlign = 'bottom'
    else if (valign === 'top') css.verticalAlign = 'top'
    return {
      type: 'cell', blocks, css, colSpan, rowSpan, rowIndex, col,
      header: false,
    }
  }

  function resolveTableWidth(tblProps, gridCols) {
    const width = tblProps.width
    if (width && width.type === 'pct' && width.w > 0) {
      return `${Number(clamp(width.w / 50, 5, 100).toFixed(2))}%`
    }
    if (width && width.type === 'dxa' && width.w > 0) {
      return `${Number(clamp(width.w / 15, 40, 2400).toFixed(2))}px`
    }
    if (tblProps.ind) {
      // Keep auto-width tables readable; indentation handled on wrapper margin.
    }
    return '100%'
  }

  function buildColWidths(gridCols, maxCols) {
    const count = Math.max(1, Math.min(maxCols, 64))
    const weights = []
    for (let i = 0; i < count; i++) {
      const value = gridCols[i]
      weights.push(Number.isFinite(value) && value > 0 ? value : 0)
    }
    const total = weights.reduce((sum, value) => sum + value, 0)
    if (total <= 0) return new Array(count).fill(`${Number((100 / count).toFixed(3))}%`)
    const missing = weights.filter(value => value === 0).length
    if (missing) {
      const average = total / (count - missing || 1)
      for (let i = 0; i < weights.length; i++) if (weights[i] === 0) weights[i] = average
    }
    const sum = weights.reduce((acc, value) => acc + value, 0)
    return weights.map(value => `${Number((value / sum * 100).toFixed(3))}%`)
  }

  function parsePartBlocks(container, ctx) {
    const blocks = []
    for (const child of elementChildren(container)) {
      const name = child.localName
      if (name === 'p') {
        const parsed = parseParagraph(child, ctx)
        blocks.push(parsed.block)
      } else if (name === 'tbl') {
        blocks.push(parseTable(child, ctx))
      } else if (name === 'sdt') {
        const content = childNamed(child, 'sdtContent')
        if (content) pushBlocks(blocks, parseBlockGroup(content, ctx))
      } else if (name === 'customXml' || name === 'ins' || name === 'del') {
        pushBlocks(blocks, parseBlockGroup(child, ctx))
      }
    }
    return blocks
  }

  function parseHeaderFooter(path) {
    if (!path) return null
    if (headerCache.has(path)) return headerCache.get(path)
    const xml = pkg.xml(path)
    if (!xml) {
      headerCache.set(path, null)
      return null
    }
    const ctx = makeContext({
      partPath: path,
      collect: false,
      noComments: true,
      editable: false,
      locked: true,
    })
    const blocks = parsePartBlocks(xml.documentElement, ctx)
    headerCache.set(path, blocks)
    return blocks
  }

  function parseCommentBlocks(comment) {
    const id = String(comment.id)
    if (commentCache.has(id)) return commentCache.get(id)
    if (!comment.element) {
      commentCache.set(id, [])
      return []
    }
    const ctx = makeContext({
      partPath: 'word/comments.xml',
      collect: false,
      noComments: true,
      editable: false,
      locked: true,
    })
    const blocks = parsePartBlocks(comment.element, ctx)
    commentCache.set(id, blocks)
    return blocks
  }

  return {
    revisions,
    referencedComments,
    parseDocument,
    parseHeaderFooter,
    parseCommentBlocks,
  }
}

function paginate(sections) {
  const pages = []
  let current = null
  const startPage = section => ({ section, blocks: [], hasContent: false })

  for (const raw of sections) {
    if (current && current.hasContent) pages.push(current)
    current = startPage(raw.sect)
    for (const block of raw.blocks) {
      if (block.type !== 'p') {
        current.blocks.push(block)
        current.hasContent = true
        continue
      }
      if (block.pPr.pageBreakBefore && current.hasContent) {
        pages.push(current)
        current = startPage(raw.sect)
      }
      const { fragments, trailingBreak } = splitParagraphFragments(block)
      for (const fragment of fragments) {
        if (fragment.breakBefore && current.hasContent) {
          pages.push(current)
          current = startPage(raw.sect)
        }
        const fragBlock = fragment.nodes === block.runs && !fragment.continuation
          ? block
          : { ...block, runs: fragment.nodes, marker: fragment.continuation ? '' : block.marker, continuation: !!fragment.continuation }
        current.blocks.push(fragBlock)
        current.hasContent = true
      }
      if (trailingBreak && current.hasContent) {
        pages.push(current)
        current = startPage(raw.sect)
      }
    }
  }
  if (current && (current.hasContent || pages.length === 0)) pages.push(current)
  if (!pages.length) {
    pages.push({ section: defaultSection(), blocks: [], hasContent: false })
  }
  return pages
}

function defaultSection() {
  return {
    pageWidth: 12240, pageHeight: 15840,
    marginTop: 1440, marginRight: 1440, marginBottom: 1440, marginLeft: 1440,
    header: 720, footer: 720, gutter: 0,
    titlePg: false, type: 'nextPage', headers: { default: null, first: null },
    footers: { default: null, first: null },
  }
}

function splitParagraphFragments(block) {
  const hasBreak = block.runs.some(node => node.type === 'break' && node.kind === 'page')
  if (!hasBreak) {
    return { fragments: [{ nodes: block.runs, breakBefore: false, continuation: false }], trailingBreak: false }
  }
  const fragments = []
  let nodes = []
  let pendingBreak = false
  let lastWasBreak = false
  const flush = () => {
    if (!nodes.length) return
    fragments.push({
      nodes,
      breakBefore: pendingBreak,
      continuation: fragments.length > 0,
    })
    nodes = []
    pendingBreak = false
  }
  for (const node of block.runs) {
    if (node.type === 'break' && node.kind === 'page') {
      flush()
      pendingBreak = true
      lastWasBreak = true
    } else {
      nodes.push(node)
      lastWasBreak = false
    }
  }
  if (nodes.length) {
    fragments.push({
      nodes,
      breakBefore: pendingBreak,
      continuation: fragments.length > 0,
    })
    pendingBreak = false
  }
  if (!fragments.length) {
    return { fragments: [], trailingBreak: pendingBreak || lastWasBreak }
  }
  return { fragments, trailingBreak: pendingBreak }
}
