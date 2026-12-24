// Lightweight tracked text revisions on the cloned word/document.xml tree.

import { attr, clamp, childNamed } from './docx-model.js'

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const XML_NS = 'http://www.w3.org/XML/1998/namespace'
const DEFAULT_AUTHOR = '本机用户'
const EXISTING_REVISION = '所选文字包含已有修订，请避开后再试。'
const LOCKED_TEXT = '所选文字包含不可直接修订的内容，请重新选择。'
const MAX_REVISION_TEXT = 2000

function makeEl(doc, local, attrs = {}) {
  const el = doc.createElementNS(W_NS, 'w:' + local)
  for (const [name, value] of Object.entries(attrs)) {
    el.setAttributeNS(W_NS, 'w:' + name, String(value))
  }
  return el
}

function setPreserve(el) {
  el.setAttributeNS(XML_NS, 'xml:space', 'preserve')
}

function cloneRPr(rPr) {
  if (!rPr) return null
  const copy = rPr.cloneNode(true)
  for (const child of Array.from(copy.children || [])) {
    if (child.localName === 'rPrChange') copy.removeChild(child)
  }
  return copy
}

function rPrTemplateFromRun(run) {
  if (!run) return null
  return cloneRPr(childNamed(run, 'rPr'))
}

function rPrTemplateFromParagraph(pXml) {
  const pPr = childNamed(pXml, 'pPr')
  if (!pPr) return null
  return cloneRPr(childNamed(pPr, 'rPr'))
}

function makeTextElement(doc, text, deleted) {
  const el = makeEl(doc, deleted ? 'delText' : 't')
  setPreserve(el)
  el.textContent = text
  return el
}

function cloneTextLike(doc, source, text) {
  const el = source.cloneNode(false)
  setPreserve(el)
  el.textContent = text
  return el
}

function createRunWithText(doc, text, rPrTemplate) {
  const run = makeEl(doc, 'r')
  if (rPrTemplate) run.append(cloneRPr(rPrTemplate))
  run.append(makeTextElement(doc, text, false))
  return run
}

function makeRunCopy(run, rPrTemplate, children) {
  if (!children.length) return null
  const copy = run.cloneNode(false)
  if (rPrTemplate) copy.append(cloneRPr(rPrTemplate))
  for (const child of children) copy.append(child)
  return copy
}

function nextRevisionId(doc) {
  let max = 0
  const nodes = doc.getElementsByTagName('*')
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]
    if (!['ins', 'del', 'moveFrom', 'moveTo'].includes(el.localName)) continue
    const raw = attr(el, 'id')
    if (raw && /^-?\d+$/.test(raw.trim())) {
      const value = Number.parseInt(raw.trim(), 10)
      if (value > max && value <= 2147483646) max = value
    }
  }
  return max + 1
}

function idGenerator(doc) {
  let next = nextRevisionId(doc)
  return () => next++
}

function createTracked(doc, change, id, author, date, runs) {
  const wrap = makeEl(doc, change === 'insert' ? 'ins' : 'del', { id, author, date })
  for (const run of runs) wrap.append(run)
  return wrap
}

function sanitizeText(input) {
  const raw = String(input ?? '')
    .replace(/\r\n?/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  if (raw.length > MAX_REVISION_TEXT) throw new Error('修订文字过长，请控制在 2000 字以内。')
  if (!raw.trim()) throw new Error('请输入要写入的修订文字。')
  return raw
}

function offsetForPoint(doc, textNode, length, container, offset) {
  if (container === textNode) return clamp(offset, 0, length)
  const atStart = doc.createRange()
  atStart.setStart(textNode, 0)
  atStart.collapse(true)
  let beforeStart
  try {
    beforeStart = atStart.comparePoint(container, offset)
  } catch {
    return null
  }
  if (beforeStart <= 0) return 0
  const atEnd = doc.createRange()
  atEnd.setStart(textNode, length)
  atEnd.collapse(true)
  const afterEnd = atEnd.comparePoint(container, offset)
  if (afterEnd >= 0) return length
  return null
}

function locateCaret(view, container, offset) {
  const doc = container.ownerDocument || container
  if (container.nodeType === 3) {
    const leaf = view.leafByNode.get(container)
    if (!leaf) return null
    return { leaf, offset: clamp(offset, 0, leaf.node.length) }
  }
  const element = container.nodeType === 1 ? container : container.parentElement
  if (!element) return null
  const pEl = element.closest('.docx-p')
  if (!pEl) return null
  const leaves = view.leaves.filter(leaf => leaf.pEl === pEl)
  if (!leaves.length) {
    const pXml = view.paragraphByEl.get(pEl)
    if (!pXml) return null
    return { emptyParagraph: true, pEl, pXml }
  }
  const pointRange = doc.createRange()
  try {
    pointRange.setStart(container, offset)
    pointRange.collapse(true)
  } catch {
    return null
  }
  for (const leaf of leaves) {
    let cmp
    try {
      cmp = pointRange.comparePoint(leaf.node, 0)
    } catch {
      continue
    }
    if (cmp >= 0) return { leaf, offset: 0 }
  }
  const last = leaves[leaves.length - 1]
  return { leaf: last, offset: last.node.length }
}

function inspectRange(view, range) {
  if (!range) throw new Error('请先在正文中选择要修订的文字。')
  if (range.collapsed) {
    const boundary = locateCaret(view, range.startContainer, range.startOffset)
    return { collapsed: true, boundary }
  }
  const doc = range.startContainer.ownerDocument
  const chunks = []
  for (const leaf of view.leaves) {
    const length = leaf.node.length
    const start = offsetForPoint(doc, leaf.node, length, range.startContainer, range.startOffset)
    const end = offsetForPoint(doc, leaf.node, length, range.endContainer, range.endOffset)
    if (start == null || end == null) continue
    const from = clamp(start, 0, length)
    const to = clamp(end, 0, length)
    if (to > from) chunks.push({ leaf, start: from, end: to })
  }
  return { collapsed: false, chunks }
}

function validateChunks(chunks) {
  if (!chunks.length) throw new Error('请在正文中选择要修订的文字。')
  for (const chunk of chunks) {
    const kind = chunk.leaf.binding.kind
    if (kind === 'ins' || kind === 'del') throw new Error(EXISTING_REVISION)
    if (kind !== 'normal') throw new Error(LOCKED_TEXT)
  }
}

function validateSameParagraph(chunks) {
  const first = chunks[0].leaf.pXml
  for (const chunk of chunks) {
    if (chunk.leaf.pXml !== first) {
      throw new Error('一次只能修订同一段落内的文字，请分段选择。')
    }
  }
}

function splitRunAt(doc, run, tEl, offset) {
  const parent = run.parentNode
  if (!parent) throw new Error('未找到可修订的文字位置，请重新打开文档。')
  const rPr = childNamed(run, 'rPr')
  const children = Array.from(run.children || [])
  const index = children.indexOf(tEl)
  if (index < 0) throw new Error('未找到可修订的文字位置，请重新选择。')
  const nextSibling = run.nextSibling
  const beforeChildren = []
  const afterChildren = []
  const text = tEl.textContent || ''
  const cut = clamp(offset, 0, text.length)
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child === rPr) continue
    if (i < index) beforeChildren.push(child)
    else if (i > index) afterChildren.push(child)
    else {
      const left = text.slice(0, cut)
      const right = text.slice(cut)
      if (left) beforeChildren.push(cloneTextLike(doc, tEl, left))
      if (right) afterChildren.push(cloneTextLike(doc, tEl, right))
    }
  }
  const beforeRun = makeRunCopy(run, rPr, beforeChildren)
  const afterRun = makeRunCopy(run, rPr, afterChildren)
  if (beforeRun) parent.insertBefore(beforeRun, run)
  if (afterRun) parent.insertBefore(afterRun, run)
  parent.removeChild(run)
  return { parent, beforeRun, afterRun, nextSibling }
}

function deleteChunksXml(doc, chunks, author, date, nextId) {
  const groups = new Map()
  for (const chunk of chunks) {
    const runEl = chunk.leaf.binding.runEl
    if (!groups.has(runEl)) groups.set(runEl, [])
    groups.get(runEl).push(chunk)
  }
  let lastDel = null
  for (const [runEl, runChunks] of groups) {
    const parent = runEl.parentNode
    if (!parent) throw new Error('未找到可修订的文字位置，请重新打开文档。')
    const rPr = childNamed(runEl, 'rPr')
    const children = Array.from(runEl.children || [])
    const selectedText = new Map()
    for (const chunk of runChunks) {
      const tEl = chunk.leaf.binding.tEl
      selectedText.set(tEl, {
        start: chunk.start,
        end: chunk.end,
      })
    }
    let firstSel = -1
    let lastSel = -1
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child.localName === 't' && selectedText.has(child)) {
        if (firstSel < 0) firstSel = i
        lastSel = i
      }
    }
    if (firstSel < 0) continue

    const beforeChildren = []
    const selectedChildren = []
    const afterChildren = []
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child === rPr) continue
      if (child.localName === 't' && selectedText.has(child)) {
        const info = selectedText.get(child)
        const text = child.textContent || ''
        const start = clamp(info.start, 0, text.length)
        const end = clamp(info.end, start, text.length)
        if (start > 0) beforeChildren.push(cloneTextLike(doc, child, text.slice(0, start)))
        if (end > start) selectedChildren.push(makeTextElement(doc, text.slice(start, end), true))
        if (end < text.length) afterChildren.push(cloneTextLike(doc, child, text.slice(end)))
      } else if (i < firstSel) {
        beforeChildren.push(child)
      } else if (i > lastSel) {
        afterChildren.push(child)
      } else if (child.localName === 't') {
        if ((child.textContent || '').length) {
          selectedChildren.push(makeTextElement(doc, child.textContent, true))
        }
      } else {
        selectedChildren.push(child)
      }
    }
    if (!selectedChildren.length) continue

    const beforeRun = makeRunCopy(runEl, rPr, beforeChildren)
    const afterRun = makeRunCopy(runEl, rPr, afterChildren)
    const selectedRun = makeRunCopy(runEl, rPr, selectedChildren)

    const previous = runEl.previousSibling
    let del = null
    if (!beforeRun && previous && previous.localName === 'del' &&
        previous._docxCreated && attr(previous, 'author') === author && attr(previous, 'date') === date) {
      previous.append(selectedRun)
      del = previous
    } else {
      del = createTracked(doc, 'delete', nextId(), author, date, [selectedRun])
      del._docxCreated = true
      parent.insertBefore(del, runEl)
    }
    if (beforeRun) parent.insertBefore(beforeRun, runEl)
    if (afterRun) parent.insertBefore(afterRun, runEl)
    parent.removeChild(runEl)
    lastDel = del
  }
  if (!lastDel) throw new Error('未能添加修订，请重新选择文字。')
  return { lastDel }
}

function normalizeAuthor(author) {
  return String(author || DEFAULT_AUTHOR).slice(0, 120)
}

function normalizeDate(date) {
  return date || new Date().toISOString()
}

export function insertTextRevision({ doc, view, range, text, author, date }) {
  const content = sanitizeText(text)
  const who = normalizeAuthor(author)
  const when = normalizeDate(date)
  const inspected = inspectRange(view, range)
  let template = null
  let pXml = null
  let targetRun = null
  let targetLeaf = null
  let offset = 0
  let emptyParagraph = false

  if (inspected.collapsed) {
    const boundary = inspected.boundary
    if (!boundary) throw new Error('请先在正文中点击要插入的位置。')
    if (boundary.emptyParagraph) {
      pXml = boundary.pXml
      emptyParagraph = true
      template = rPrTemplateFromParagraph(pXml)
    } else {
      const kind = boundary.leaf.binding.kind
      if (kind === 'ins' || kind === 'del') throw new Error(EXISTING_REVISION)
      if (kind !== 'normal') throw new Error(LOCKED_TEXT)
      targetLeaf = boundary.leaf
      targetRun = boundary.leaf.binding.runEl
      offset = boundary.offset
      template = rPrTemplateFromRun(targetRun)
    }
  } else {
    validateChunks(inspected.chunks)
    const last = inspected.chunks[inspected.chunks.length - 1]
    targetLeaf = last.leaf
    targetRun = last.leaf.binding.runEl
    offset = last.end
    template = rPrTemplateFromRun(targetRun)
  }

  const nextId = idGenerator(doc)
  const run = createRunWithText(doc, content, template)
  const ins = createTracked(doc, 'insert', nextId(), who, when, [run])
  ins._docxCreated = true

  if (emptyParagraph) {
    const pPr = childNamed(pXml, 'pPr')
    if (pPr && pPr.nextSibling) pXml.insertBefore(ins, pPr.nextSibling)
    else pXml.append(ins)
  } else {
    const split = splitRunAt(doc, targetRun, targetLeaf.binding.tEl, offset)
    const ref = split.afterRun || split.nextSibling
    split.parent.insertBefore(ins, ref)
  }
  return { ok: true, kind: 'insert' }
}

export function deleteSelectionRevision({ doc, view, range, author, date }) {
  const who = normalizeAuthor(author)
  const when = normalizeDate(date)
  const inspected = inspectRange(view, range)
  if (inspected.collapsed) throw new Error('请先在正文中选择要删除的文字。')
  validateChunks(inspected.chunks)
  validateSameParagraph(inspected.chunks)
  const nextId = idGenerator(doc)
  deleteChunksXml(doc, inspected.chunks, who, when, nextId)
  return { ok: true, kind: 'delete' }
}

export function replaceSelectionRevision({ doc, view, range, text, author, date }) {
  const content = sanitizeText(text)
  const who = normalizeAuthor(author)
  const when = normalizeDate(date)
  const inspected = inspectRange(view, range)
  if (inspected.collapsed) throw new Error('请先在正文中选择要改写的文字。')
  validateChunks(inspected.chunks)
  validateSameParagraph(inspected.chunks)
  const lastChunk = inspected.chunks[inspected.chunks.length - 1]
  const template = rPrTemplateFromRun(lastChunk.leaf.binding.runEl)
  const nextId = idGenerator(doc)
  const { lastDel } = deleteChunksXml(doc, inspected.chunks, who, when, nextId)
  const insRun = createRunWithText(doc, content, template)
  const ins = createTracked(doc, 'insert', nextId(), who, when, [insRun])
  ins._docxCreated = true
  if (!lastDel.parentNode) throw new Error('未能定位修订位置，请重新选择。')
  lastDel.parentNode.insertBefore(ins, lastDel.nextSibling)
  return { ok: true, kind: 'replace' }
}
