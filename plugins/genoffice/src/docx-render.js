// Render the parsed DOCX model into paper pages and the comments/revisions aside.

import { safeDate } from './docx-model.js'

const REVISION_LIMIT = 500
const COMMENT_LIMIT = 300
const SNIPPET_LIMIT = 2000

function applyCss(el, css, docColor) {
  if (css) {
    for (const key of Object.keys(css)) {
      const value = css[key]
      if (value == null) continue
      el.style[key] = value
    }
  }
  if (docColor) {
    el.style.setProperty('--docx-fg', docColor)
    el.classList.add('docx-colored')
  }
}

function formatSnippet(text) {
  const clean = String(text || '').replace(/\r\n?/g, '\n')
  if (clean.length > SNIPPET_LIMIT) return clean.slice(0, SNIPPET_LIMIT) + '…'
  return clean
}

export function renderDocxView({
  model, styleBook, comments, pagesEl, asideEl, layoutEl,
  activeCommentId = null, onCommentSelect = null,
}) {
  const displayComments = comments.list.map((item, index) => ({ ...item, index: index + 1 }))
  const knownComments = new Set(displayComments.map(item => item.id))
  for (const id of model.referencedComments) {
    if (knownComments.has(id)) continue
    knownComments.add(id)
    displayComments.push({
      id, author: '未知作者', date: '', initials: '', element: null,
      missing: true, index: displayComments.length + 1,
    })
  }
  const commentIndex = new Map(displayComments.map(item => [item.id, item.index]))
  const commentById = new Map(displayComments.map(item => [item.id, item]))

  function createState(editable) {
    return {
      editable,
      leaves: [],
      leafByNode: new Map(),
      paragraphByEl: new Map(),
      activeComments: new Set(),
      renderedMarkers: new Set(),
      markers: new Map(),
      commentRanges: [],
      commentIndex, commentById,
      onMarkerClick: null,
    }
  }

  const bodyState = createState(true)
  const sectionCounts = new Map()

  function renderMarker(id, container, state) {
    if (state.renderedMarkers.has(id)) return
    const index = state.commentIndex.get(id)
    const comment = state.commentById.get(id)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'docx-comment-mark'
    btn.dataset.commentId = id
    btn.textContent = index != null ? String(index) : '?'
    const author = comment?.author || '未知作者'
    btn.setAttribute('aria-label', `批注 ${index != null ? index : ''}：${author}`)
    btn.setAttribute('aria-pressed', 'false')
    const date = comment?.date ? ` · ${safeDate(comment.date)}` : ''
    btn.title = `批注 ${index != null ? index : ''} · ${author}${date}`
    btn.addEventListener('click', () => state.onMarkerClick?.(id))
    state.renderedMarkers.add(id)
    if (!state.markers.has(id)) state.markers.set(id, [])
    state.markers.get(id).push(btn)
    container.append(btn)
  }

  function appendWithComments(el, container, state) {
    if (!state.activeComments.size) {
      container.append(el)
      return
    }
    const ids = Array.from(state.activeComments)
    const wrap = document.createElement('span')
    wrap.className = 'docx-comment-range'
    wrap.dataset.commentIds = ids.join(' ')
    wrap.append(el)
    state.commentRanges.push({ el: wrap, ids })
    container.append(wrap)
  }

  function renderInline(nodes, container, state, leafInfo, pageNo, total) {
    for (const node of nodes || []) {
      if (node.type === 'text') {
        const span = document.createElement('span')
        span.className = 'docx-text'
        applyCss(span, node.css, node.docColor)
        span.textContent = node.text
        if (state.editable && leafInfo && node.binding && span.firstChild) {
          const leaf = {
            node: span.firstChild, binding: node.binding,
            span, pEl: leafInfo.pEl, pXml: leafInfo.pXml,
          }
          state.leaves.push(leaf)
          state.leafByNode.set(span.firstChild, leaf)
        }
        appendWithComments(span, container, state)
      } else if (node.type === 'tab') {
        const span = document.createElement('span')
        span.className = 'docx-tab'
        applyCss(span, node.css, node.docColor)
        span.textContent = '\t'
        appendWithComments(span, container, state)
      } else if (node.type === 'break') {
        const br = document.createElement('br')
        if (node.kind === 'page') br.className = 'docx-pagebreak'
        container.append(br)
      } else if (node.type === 'image') {
        const media = createImage(node)
        appendWithComments(media, container, state)
      } else if (node.type === 'commentStart') {
        state.activeComments.add(node.id)
        renderMarker(node.id, container, state)
      } else if (node.type === 'commentEnd') {
        state.activeComments.delete(node.id)
      } else if (node.type === 'commentRef') {
        renderMarker(node.id, container, state)
      } else if (node.type === 'rev') {
        const wrap = document.createElement(node.change === 'insert' ? 'ins' : 'del')
        wrap.className = node.change === 'insert' ? 'docx-ins' : 'docx-del'
        wrap.dataset.revId = node.id
        wrap.dataset.author = node.author
        wrap.dataset.date = node.date
        const date = node.date ? ` · ${safeDate(node.date)}` : ''
        wrap.title = `${node.change === 'insert' ? '插入' : '删除'} · ${node.author}${date}`
        renderInline(node.children, wrap, state, leafInfo, pageNo, total)
        container.append(wrap)
      } else if (node.type === 'link') {
        const span = document.createElement('span')
        span.className = 'docx-link'
        span.title = '链接（预览中不可打开）'
        renderInline(node.children, span, state, leafInfo, pageNo, total)
        container.append(span)
      } else if (node.type === 'field') {
        const span = document.createElement('span')
        span.className = 'docx-field'
        span.textContent = node.name === 'PAGE' ? String(pageNo) : String(total)
        container.append(span)
      }
    }
  }

  function createImage(node) {
    if (node.missing || !node.src) {
      const placeholder = document.createElement('span')
      placeholder.className = 'docx-image-placeholder'
      placeholder.textContent = `图片无法预览（${node.alt || '文档图片'}）`
      return placeholder
    }
    const img = document.createElement('img')
    img.className = node.block ? 'docx-image is-block' : 'docx-image'
    img.src = node.src
    img.alt = node.alt || '文档图片'
    img.draggable = false
    img.decoding = 'async'
    img.style.width = `${Number(node.width.toFixed(2))}px`
    img.style.height = 'auto'
    img.style.aspectRatio = `${Number(node.width.toFixed(2))} / ${Number(node.height.toFixed(2))}`
    img.style.maxWidth = '100%'
    img.addEventListener('error', () => {
      const placeholder = document.createElement('span')
      placeholder.className = 'docx-image-placeholder'
      placeholder.textContent = `图片无法预览（${img.alt || '文档图片'}）`
      img.replaceWith(placeholder)
    })
    return img
  }

  function renderParagraph(block, container, state, pageNo, total) {
    const el = document.createElement(block.heading ? `h${block.heading}` : 'p')
    el.className = 'docx-p'
    if (block.heading) el.classList.add(`docx-h${block.heading}`)
    if (block.list) el.classList.add('docx-list')
    if (block.empty) el.classList.add('is-empty')
    applyCss(el, block.css, null)
    const leafInfo = state.editable ? { pEl: el, pXml: block.pXml } : null
    if (state.editable) state.paragraphByEl.set(el, block.pXml)
    if (block.list) {
      const marker = document.createElement('span')
      marker.className = 'docx-list-marker'
      applyCss(marker, block.markerCss, block.markerDocColor)
      marker.style.display = 'inline-block'
      marker.style.whiteSpace = 'pre'
      marker.style.width = `${Number((block.markerWidth || 18).toFixed(2))}px`
      marker.style.textAlign = block.markerAlign === 'right' ? 'right' : block.markerAlign === 'center' ? 'center' : 'left'
      marker.textContent = block.marker ?? ''
      el.append(marker)
    }
    renderInline(block.runs, el, state, leafInfo, pageNo, total)
    container.append(el)
  }

  function renderTable(block, container, state, pageNo, total) {
    const wrap = document.createElement('div')
    wrap.className = 'docx-table-wrap'
    wrap.tabIndex = 0
    wrap.setAttribute('role', 'region')
    wrap.setAttribute('aria-label', '表格')
    const table = document.createElement('table')
    table.className = 'docx-table'
    table.style.width = block.tableWidth || '100%'
    table.style.tableLayout = 'fixed'
    table.style.borderCollapse = 'collapse'
    if (block.tableMargin?.marginLeft) table.style.marginLeft = block.tableMargin.marginLeft
    if (block.tableMargin?.marginRight) table.style.marginRight = block.tableMargin.marginRight
    if (block.colWidths?.length) {
      const colgroup = document.createElement('colgroup')
      for (const width of block.colWidths) {
        const col = document.createElement('col')
        col.style.width = width
        colgroup.append(col)
      }
      table.append(colgroup)
    }
    const tbody = document.createElement('tbody')
    for (const row of block.rows) {
      const tr = document.createElement('tr')
      for (const cell of row.cells) {
        const cellEl = document.createElement(row.header ? 'th' : 'td')
        if (row.header) cellEl.scope = 'col'
        if (cell.colSpan > 1) cellEl.colSpan = cell.colSpan
        if (cell.rowSpan > 1) cellEl.rowSpan = cell.rowSpan
        applyCss(cellEl, cell.css, null)
        if (cell.blocks?.length) renderBlocks(cell.blocks, cellEl, state, pageNo, total)
        tr.append(cellEl)
      }
      tbody.append(tr)
    }
    table.append(tbody)
    wrap.append(table)
    container.append(wrap)
  }

  function renderBlocks(blocks, container, state, pageNo, total) {
    for (const block of blocks || []) {
      if (block.type === 'p') renderParagraph(block, container, state, pageNo, total)
      else if (block.type === 'tbl') renderTable(block, container, state, pageNo, total)
      else if (block.type === 'group') renderBlocks(block.blocks, container, state, pageNo, total)
    }
  }

  function makePage(page) {
    const section = page.section
    const count = (sectionCounts.get(section) || 0) + 1
    sectionCounts.set(section, count)
    const sectionIndex = count

    const pageEl = document.createElement('section')
    pageEl.className = 'docx-page'
    pageEl.setAttribute('aria-label', `第 ${page.pageNo} 页，共 ${page.totalPages} 页`)
    const wPx = section.pageWidth / 15
    const hPx = section.pageHeight / 15
    pageEl.style.setProperty('--docx-page-width', `${wPx.toFixed(2)}px`)
    pageEl.style.setProperty('--docx-page-height', `${hPx.toFixed(2)}px`)
    pageEl.style.setProperty('--docx-page-mt', `${(section.marginTop / 15).toFixed(2)}px`)
    pageEl.style.setProperty('--docx-page-mr', `${(section.marginRight / 15).toFixed(2)}px`)
    pageEl.style.setProperty('--docx-page-mb', `${(section.marginBottom / 15).toFixed(2)}px`)
    pageEl.style.setProperty('--docx-page-ml', `${((section.marginLeft + section.gutter) / 15).toFixed(2)}px`)
    pageEl.style.setProperty('--docx-head-top', `${(section.header / 15).toFixed(2)}px`)
    pageEl.style.setProperty('--docx-foot-bottom', `${(section.footer / 15).toFixed(2)}px`)

    const firstOfSection = sectionIndex === 1
    const headerPath = firstOfSection && section.titlePg
      ? (section.headers.first || section.headers.default)
      : section.headers.default
    const footerPath = firstOfSection && section.titlePg
      ? (section.footers.first || section.footers.default)
      : section.footers.default

    if (headerPath) {
      const blocks = model.parser.parseHeaderFooter(headerPath)
      if (blocks?.length) {
        const header = document.createElement('header')
        header.className = 'docx-page-head'
        const aux = createState(false)
        renderBlocks(blocks, header, aux, page.pageNo, page.totalPages)
        pageEl.append(header)
      }
    }

    const body = document.createElement('div')
    body.className = 'docx-page-body'
    const documentHasContent = model.pages.some(item => item.blocks.length > 0)
    if (!documentHasContent && page.pageNo === 1) {
      const empty = document.createElement('div')
      empty.className = 'docx-empty'
      empty.textContent = '此文档没有可显示的正文内容，请检查后重新打开。'
      body.append(empty)
    } else {
      renderBlocks(page.blocks, body, bodyState, page.pageNo, page.totalPages)
    }
    pageEl.append(body)

    if (footerPath) {
      const blocks = model.parser.parseHeaderFooter(footerPath)
      if (blocks?.length) {
        const footer = document.createElement('footer')
        footer.className = 'docx-page-foot'
        const aux = createState(false)
        renderBlocks(blocks, footer, aux, page.pageNo, page.totalPages)
        pageEl.append(footer)
      }
    }
    return pageEl
  }

  const pageNodes = model.pages.map(makePage)
  pagesEl.replaceChildren(...pageNodes)

  const cards = new Map()
  const markerButtons = bodyState.markers
  const rangeEntries = bodyState.commentRanges
  let activeId = activeCommentId && (markerButtons.has(activeCommentId) || commentById.has(activeCommentId))
    ? activeCommentId
    : null

  function applyActive() {
    for (const [id, list] of markerButtons) {
      for (const button of list) {
        const active = id === activeId
        button.classList.toggle('is-active', active)
        button.setAttribute('aria-pressed', active ? 'true' : 'false')
      }
    }
    for (const [id, card] of cards) card.classList.toggle('is-active', id === activeId)
    for (const entry of rangeEntries) {
      const active = !!activeId && entry.ids.includes(activeId)
      entry.el.classList.toggle('is-active', active)
    }
  }

  bodyState.onMarkerClick = id => {
    activeId = activeId === id ? null : id
    applyActive()
    if (activeId) {
      const card = cards.get(activeId)
      if (card) {
        card.tabIndex = -1
        card.focus({ preventScroll: true })
        card.scrollIntoView({ block: 'center' })
      }
    }
    onCommentSelect?.(activeId)
  }

  function renderSidebar() {
    asideEl.replaceChildren()
    const hasComments = displayComments.length > 0
    const hasRevisions = model.revisions.length > 0
    if (!hasComments && !hasRevisions) {
      asideEl.hidden = true
      layoutEl.classList.remove('has-side')
      return
    }
    asideEl.hidden = false
    layoutEl.classList.add('has-side')

    if (hasComments) {
      const section = document.createElement('section')
      section.className = 'docx-side-section'
      section.setAttribute('aria-labelledby', 'docx-comments-title')
      const title = document.createElement('h2')
      title.className = 'docx-side-title'
      title.id = 'docx-comments-title'
      title.textContent = '批注'
      const count = document.createElement('span')
      count.className = 'docx-side-count'
      count.textContent = String(displayComments.length)
      title.append(' ', count)
      section.append(title)

      const list = document.createElement('ol')
      list.className = 'docx-comment-list'
      const shown = displayComments.slice(0, COMMENT_LIMIT)
      for (const item of shown) {
        const li = document.createElement('li')
        li.className = 'docx-comment-card'
        li.dataset.commentId = item.id
        cards.set(item.id, li)

        const head = document.createElement('div')
        head.className = 'docx-comment-head'
        const badge = document.createElement('span')
        badge.className = 'docx-comment-badge'
        badge.textContent = String(item.index)
        const author = document.createElement('span')
        author.className = 'docx-comment-author'
        author.textContent = item.author || '未知作者'
        head.append(badge, author)
        if (item.date) {
          const time = document.createElement('time')
          time.className = 'docx-meta'
          time.dateTime = item.date
          time.textContent = safeDate(item.date)
          head.append(time)
        }
        li.append(head)

        const body = document.createElement('div')
        body.className = 'docx-comment-body'
        if (item.missing) {
          const p = document.createElement('p')
          p.className = 'docx-p'
          p.textContent = '未找到批注内容。'
          body.append(p)
        } else {
          const blocks = model.parser.parseCommentBlocks(item)
          const aux = createState(false)
          renderBlocks(blocks, body, aux, 1, model.pages.length || 1)
        }
        li.append(body)

        if (markerButtons.has(item.id)) {
          const locate = document.createElement('button')
          locate.type = 'button'
          locate.className = 'btn ghost btn-sm docx-locate'
          locate.textContent = '定位'
          locate.setAttribute('aria-label', `定位到批注 ${item.index}`)
          locate.addEventListener('click', () => {
            activeId = item.id
            applyActive()
            onCommentSelect?.(activeId)
            const marker = markerButtons.get(item.id)?.[0]
            if (marker) {
              marker.scrollIntoView({ block: 'center' })
              marker.focus({ preventScroll: true })
            }
          })
          li.append(locate)
        }
        list.append(li)
      }
      section.append(list)
      if (displayComments.length > shown.length) {
        const more = document.createElement('p')
        more.className = 'docx-side-more'
        more.textContent = `其余 ${displayComments.length - shown.length} 条批注未在侧栏列出。`
        section.append(more)
      }
      asideEl.append(section)
    }

    if (hasRevisions) {
      const section = document.createElement('section')
      section.className = 'docx-side-section'
      section.setAttribute('aria-labelledby', 'docx-revisions-title')
      const title = document.createElement('h2')
      title.className = 'docx-side-title'
      title.id = 'docx-revisions-title'
      title.textContent = '修订'
      const count = document.createElement('span')
      count.className = 'docx-side-count'
      count.textContent = String(model.revisions.length)
      title.append(' ', count)
      section.append(title)

      const list = document.createElement('ul')
      list.className = 'docx-rev-list'
      const shown = model.revisions.slice(0, REVISION_LIMIT)
      for (const entry of shown) {
        const li = document.createElement('li')
        li.className = 'docx-rev-item'
        li.dataset.revId = entry.id
        const head = document.createElement('div')
        head.className = 'docx-rev-head'
        const kind = document.createElement('span')
        kind.className = 'docx-rev-kind ' + (entry.change === 'insert' ? 'is-insert' : 'is-delete')
        kind.textContent = entry.change === 'insert' ? '插入' : '删除'
        const author = document.createElement('span')
        author.className = 'docx-rev-author'
        author.textContent = entry.author || '未知作者'
        head.append(kind, author)
        if (entry.date) {
          const time = document.createElement('time')
          time.className = 'docx-meta'
          time.dateTime = entry.date
          time.textContent = safeDate(entry.date)
          head.append(time)
        }
        const text = document.createElement('p')
        text.className = 'docx-rev-text'
        const snippet = formatSnippet(entry.text)
        text.textContent = snippet || '（无文本内容）'
        li.append(head, text)
        list.append(li)
      }
      section.append(list)
      if (model.revisions.length > shown.length) {
        const more = document.createElement('p')
        more.className = 'docx-side-more'
        more.textContent = `其余 ${model.revisions.length - shown.length} 条修订未在侧栏列出。`
        section.append(more)
      }
      asideEl.append(section)
    }
    applyActive()
  }

  applyActive()
  renderSidebar()

  return {
    leaves: bodyState.leaves,
    leafByNode: bodyState.leafByNode,
    paragraphByEl: bodyState.paragraphByEl,
    revisions: model.revisions,
    comments: displayComments,
    setActiveComment: id => {
      activeId = id
      applyActive()
    },
    getActiveComment: () => activeId,
  }
}
