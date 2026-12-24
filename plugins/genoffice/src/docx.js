// GenOffice DOCX viewer entry: preview + tracked text revisions + copy export.

import {
  parseTheme, createStyleBook, createNumbering, parseComments,
} from './docx-model.js'
import { buildDocxModel } from './docx-ir.js'
import { renderDocxView } from './docx-render.js'
import {
  insertTextRevision, deleteSelectionRevision, replaceSelectionRevision,
} from './docx-revise.js'

const AUTHOR = '本机用户'
const HINT_TEXT = '选中文字可改写或删除，点击正文可定位插入点。'
const INITIAL_STATUS = '添加修订后可导出副本，原件保持不变。'

function makeButton(text, className, type = 'button') {
  const button = document.createElement('button')
  button.type = type
  button.className = className
  button.textContent = text
  return button
}

function isInEditableBody(node, pagesEl) {
  const el = node.nodeType === 1 ? node : node.parentElement
  if (!el) return false
  if (el.closest('button')) return false
  const body = el.closest('.docx-page-body')
  return !!(body && pagesEl.contains(body))
}

export function renderDocx(pkg, root, onExport) {
  if (!pkg || typeof pkg.xml !== 'function' || typeof pkg.replaceXml !== 'function') {
    throw new Error('当前环境无法读取 Word 文档。')
  }
  if (!root) throw new Error('未找到文档显示区域。')
  const originalDoc = pkg.xml('word/document.xml')
  if (!originalDoc) throw new Error('文档缺少 Word 正文，无法预览。')
  const rootElement = originalDoc.documentElement
  if (!rootElement || rootElement.localName !== 'document') {
    throw new Error('Word 文档正文结构无效，无法预览。')
  }
  let workingDoc = originalDoc.cloneNode(true)
  if (!workingDoc || typeof workingDoc.createElementNS !== 'function') {
    const xml = new XMLSerializer().serializeToString(originalDoc)
    workingDoc = new DOMParser().parseFromString(xml, 'application/xml')
    if (workingDoc.getElementsByTagNameNS('*', 'parsererror').length) {
      throw new Error('Word 文档正文结构无效，无法预览。')
    }
  }

  const theme = parseTheme(pkg.xml('word/theme/theme1.xml'))
  const styleBook = createStyleBook(pkg.xml('word/styles.xml'), theme)
  const numbering = createNumbering(pkg.xml('word/numbering.xml'))
  const comments = parseComments(pkg.xml('word/comments.xml'))

  const uid = 'docx-' + Math.random().toString(36).slice(2, 8)
  const app = document.createElement('div')
  app.className = 'docx-app'

  const bar = document.createElement('div')
  bar.className = 'docx-bar'
  bar.setAttribute('role', 'group')
  bar.setAttribute('aria-label', '文本修订')

  const main = document.createElement('div')
  main.className = 'docx-bar-main'

  const label = document.createElement('label')
  label.className = 'docx-label'
  label.htmlFor = uid + '-input'
  label.textContent = '修订文字'

  const input = document.createElement('input')
  input.type = 'text'
  input.id = uid + '-input'
  input.className = 'docx-input'
  input.maxLength = 2000
  input.placeholder = '输入插入或改写的内容'
  input.autocomplete = 'off'
  input.spellcheck = false

  const insertBtn = makeButton('插入', 'btn subtle')
  const replaceBtn = makeButton('改写所选', 'btn subtle')
  const deleteBtn = makeButton('删除所选', 'btn subtle')
  const exportBtn = makeButton('导出修订副本', 'btn primary')

  const hint = document.createElement('p')
  hint.className = 'docx-hint'
  hint.id = uid + '-hint'
  hint.textContent = HINT_TEXT
  input.setAttribute('aria-describedby', hint.id)
  for (const button of [insertBtn, replaceBtn, deleteBtn]) {
    button.setAttribute('aria-describedby', hint.id)
  }

  const status = document.createElement('p')
  status.className = 'docx-status'
  status.id = uid + '-status'
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')

  const end = document.createElement('div')
  end.className = 'docx-bar-end'

  main.append(label, input, insertBtn, replaceBtn, deleteBtn)
  end.append(exportBtn)
  bar.append(main, end, hint, status)

  const layout = document.createElement('div')
  layout.className = 'docx-layout'
  const pagesEl = document.createElement('div')
  pagesEl.className = 'docx-pages'
  const aside = document.createElement('aside')
  aside.className = 'docx-side'
  aside.setAttribute('aria-label', '批注与修订')
  aside.hidden = true
  layout.append(pagesEl, aside)
  app.append(bar, layout)
  root.replaceChildren(app)

  const canExport = typeof onExport === 'function'
  let view = null
  let lastRange = null
  let activeCommentId = null
  let dirty = false
  let exported = false
  let exporting = false

  function setStatus(text, tone = '') {
    status.textContent = text
    status.classList.toggle('is-error', tone === 'error')
    status.classList.toggle('is-ok', tone === 'ok')
  }

  function updateExportState() {
    if (!canExport) {
      exportBtn.disabled = true
      exportBtn.textContent = '导出修订副本'
    } else if (exporting) {
      exportBtn.disabled = true
      exportBtn.textContent = '正在导出…'
    } else if (dirty) {
      exportBtn.disabled = false
      exportBtn.textContent = '导出修订副本'
    } else if (exported) {
      exportBtn.disabled = true
      exportBtn.textContent = '已导出副本'
    } else {
      exportBtn.disabled = true
      exportBtn.textContent = '导出修订副本'
    }
    exportBtn.setAttribute('aria-describedby', status.id)
  }

  function setEditDisabled(disabled) {
    input.disabled = disabled
    insertBtn.disabled = disabled
    replaceBtn.disabled = disabled
    deleteBtn.disabled = disabled
  }

  function renderCurrent() {
    const model = buildDocxModel({
      pkg, doc: workingDoc, styleBook, numbering, comments,
    })
    view = renderDocxView({
      model, styleBook, comments, pagesEl, asideEl: aside, layoutEl: layout,
      activeCommentId, onCommentSelect: id => {
        activeCommentId = id
        if (!exporting && status.classList.contains('is-error')) {
          setStatus(dirty ? '当前修订尚未导出。' : INITIAL_STATUS)
        }
      },
    })
    activeCommentId = view.getActiveComment()
  }

  function refreshView() {
    lastRange = null
    try {
      renderCurrent()
    } catch (error) {
      throw new Error(error?.message || '文档重新渲染失败。')
    }
  }

  function captureSelection() {
    const selection = document.getSelection()
    if (!selection || !selection.rangeCount) return
    const range = selection.getRangeAt(0)
    if (!isInEditableBody(range.startContainer, pagesEl) ||
        !isInEditableBody(range.endContainer, pagesEl)) return
    lastRange = range.cloneRange()
  }

  function performEdit(kind) {
    if (exporting) return
    if (!canExport) {
      setStatus('当前环境不支持导出修订副本，仅可预览文档。', 'error')
      return
    }
    if (!lastRange) {
      setStatus(kind === 'insert' ? '请先在正文中点击要插入文字的位置。' : '请先在正文中选择要修订的文字。', 'error')
      return
    }
    const range = lastRange.cloneRange()
    const date = new Date().toISOString()
    let successText = ''
    try {
      if (kind === 'insert') {
        insertTextRevision({ doc: workingDoc, view, range, text: input.value, author: AUTHOR, date })
        successText = '已添加插入修订。'
      } else if (kind === 'delete') {
        deleteSelectionRevision({ doc: workingDoc, view, range, author: AUTHOR, date })
        successText = '已添加删除修订。'
      } else {
        replaceSelectionRevision({ doc: workingDoc, view, range, text: input.value, author: AUTHOR, date })
        successText = '已添加改写修订。'
      }
    } catch (error) {
      setStatus(error?.message || '未能添加修订，请重新选择文字。', 'error')
      return
    }
    input.value = ''
    dirty = true
    exported = false
    refreshView()
    updateExportState()
    setStatus(successText + ' 可继续修订或导出副本。', 'ok')
  }

  async function exportCopy() {
    if (!canExport || exporting || !dirty) return
    exporting = true
    setEditDisabled(true)
    updateExportState()
    setStatus('正在生成修订副本…')
    try {
      const bytes = await pkg.replaceXml('word/document.xml', workingDoc)
      await onExport(bytes)
      exported = true
      dirty = false
      setStatus('修订副本已导出，原件保持不变。', 'ok')
    } catch (error) {
      const message = error?.message && /[\u4e00-\u9fff]/.test(error.message)
        ? error.message
        : '导出失败，修订仍保留在当前页面，请重试。'
      setStatus(message, 'error')
    } finally {
      exporting = false
      setEditDisabled(false)
      updateExportState()
    }
  }

  insertBtn.addEventListener('click', () => performEdit('insert'))
  replaceBtn.addEventListener('click', () => performEdit('replace'))
  deleteBtn.addEventListener('click', () => performEdit('delete'))
  exportBtn.addEventListener('click', exportCopy)
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      performEdit('insert')
    }
  })

  if (root._docxAbort) root._docxAbort.abort()
  const controller = new AbortController()
  root._docxAbort = controller
  document.addEventListener('selectionchange', captureSelection, { signal: controller.signal })
  root.addEventListener('mouseup', captureSelection, { signal: controller.signal })
  root.addEventListener('keyup', captureSelection, { signal: controller.signal })

  renderCurrent()

  if (!canExport) {
    setEditDisabled(true)
    setStatus('当前环境不支持导出修订副本，仅可预览文档。')
  } else {
    setStatus(INITIAL_STATUS)
  }
  updateExportState()
}
