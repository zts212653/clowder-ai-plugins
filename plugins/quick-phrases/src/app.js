import { request } from './bridge.js'
import { downloadBackup } from '../../../scripts/tier1/storage.js'
import { load, save, isPersistent } from './storage.js'
import { el, icon } from './dom.js'
import {
  ALL_CATEGORY_ID,
  LIMITS,
  LibraryError,
  addCategory,
  addPhrase,
  deleteCategory,
  deletePhrase,
  findPhrase,
  importLibrary,
  renameCategory,
  searchPhrases,
  serializeLibrary,
  updatePhrase,
} from './model.js'
import {
  createImeGuard,
  createLibraryStore,
  insertPhrase,
} from './runtime.js'

function summarize(text, max = 36) {
  const compact = String(text).replace(/\s+/g, ' ').trim()
  const chars = Array.from(compact)
  if (chars.length <= max) return compact
  return `${chars.slice(0, max).join('')}…`
}

function errorText(error, fallback) {
  if (error && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim()
  }
  if (typeof error === 'string' && error.trim()) return error.trim()
  return fallback
}

function countPhrases(library) {
  return library.categories.reduce((total, category) => total + category.phrases.length, 0)
}

function parseErrorField(error) {
  if (error instanceof LibraryError && error.field) return error.field
  return 'form'
}

export function mountQuickPhrases(host) {
  const store = createLibraryStore({ loadFn: load, saveFn: save })
  const ime = createImeGuard()

  const state = {
    loading: true,
    view: 'list',
    library: null,
    loadError: null,
    memoryOnly: false,
    query: '',
    filterCategoryId: ALL_CATEGORY_ID,
    visible: [],
    status: null,
    error: null,
    busy: false,
    insertingId: null,
    focusRequest: null,
    editingPhraseId: null,
    draft: { text: '', categoryId: null },
    editorError: null,
    manage: {
      addName: '',
      addError: null,
      editId: null,
      editName: '',
      editError: null,
      deleteId: null,
    },
    importText: '',
  }

  host.textContent = ''
  const noticesHost = el('div', { class: 'qp-notices' })
  const viewHost = el('div', { class: 'qp-view-root' })
  const shell = el('div', { class: 'qp' }, [noticesHost, viewHost])
  host.appendChild(shell)

  shell.addEventListener(
    'compositionstart',
    () => {
      ime.start()
    },
    true,
  )
  shell.addEventListener(
    'compositionend',
    () => {
      ime.end()
    },
    true,
  )
  shell.addEventListener('keydown', handleGlobalKeydown)

  function makeActionButton(action, defaultVariant = 'ghost') {
    const variant = action.variant || defaultVariant
    return el(
      'button',
      {
        type: 'button',
        class: `btn ${variant} btn-sm`,
        onclick: (event) => {
          try {
            const result = typeof action.run === 'function' ? action.run(event) : undefined
            if (result && typeof result.catch === 'function') {
              result.catch(() => {})
            }
          } catch {
            // 操作自身会在界面中报告错误。
          }
        },
      },
      action.label,
    )
  }

  function buildBanner({ tone, iconName, text, role, actions = [] }) {
    const bodyChildren = [el('span', { class: 'qp-banner-text', text })]
    if (actions.length > 0) {
      bodyChildren.push(
        el(
          'div',
          { class: 'qp-banner-actions' },
          actions.map((action) => makeActionButton(action)),
        ),
      )
    }
    return el('div', { class: `qp-banner qp-banner-${tone}`, role }, [
      el('span', { class: `qp-banner-ico qp-banner-ico-${tone}` }, icon(iconName, 15)),
      el('div', { class: 'qp-banner-body' }, bodyChildren),
    ])
  }

  function dismissStatus() {
    state.status = null
    renderNotices()
    restoreNoticeFocus()
  }

  function dismissError() {
    state.error = null
    renderNotices()
    restoreNoticeFocus()
  }

  function restoreNoticeFocus() {
    const preferred = [
      '[data-search]',
      '[data-load-retry]',
      '[data-cat-add-input]',
      '[data-phrase-text]',
      '[data-import-text]',
      '[data-backup-back]',
      '[data-categories-back]',
    ]
    for (const selector of preferred) {
      const node = viewHost.querySelector(selector)
      if (node) {
        node.focus()
        return
      }
    }
    const fallback = viewHost.querySelector('button, input, textarea, select')
    if (fallback) fallback.focus()
  }

  function renderNotices() {
    noticesHost.textContent = ''
    if (state.memoryOnly && state.library) {
      noticesHost.appendChild(
        buildBanner({
          tone: 'neutral',
          iconName: 'info',
          role: 'note',
          text: '当前宿主不支持保存，改动仅在本次打开期间有效。',
          actions: [
            {
              label: '导出备份',
              variant: 'subtle',
              run: () => openBackup(),
            },
          ],
        }),
      )
    }
    if (state.error) {
      noticesHost.appendChild(
        buildBanner({
          tone: 'error',
          iconName: 'circle-alert',
          role: 'alert',
          text: state.error.message,
          actions: [{ label: '关闭', run: () => dismissError() }],
        }),
      )
    }
    if (state.status) {
      const actions = []
      if (state.status.action) {
        actions.push({
          label: state.status.action.label,
          variant: 'subtle',
          run: state.status.action.run,
        })
      }
      if (!state.status.busy) {
        actions.push({ label: '关闭', run: () => dismissStatus() })
      }
      noticesHost.appendChild(
        buildBanner({
          tone: 'info',
          iconName: 'info',
          role: 'status',
          text: state.status.message,
          actions,
        }),
      )
    }
  }

  function findFocusNode(request) {
    if (!request || !request.attr) return null
    const nodes = viewHost.querySelectorAll(`[${request.attr}]`)
    for (const node of nodes) {
      if (
        request.value === null ||
        request.value === undefined ||
        node.getAttribute(request.attr) === String(request.value)
      ) {
        return node
      }
    }
    return null
  }

  function applyFocus() {
    const request = state.focusRequest
    state.focusRequest = null
    if (!request) return
    let node = findFocusNode(request)
    if (!node && request.fallbackAttr) node = findFocusNode({ attr: request.fallbackAttr })
    if (!node) return
    node.focus()
    if (
      request.selectEnd &&
      typeof node.setSelectionRange === 'function' &&
      typeof node.value === 'string'
    ) {
      const end = node.value.length
      node.setSelectionRange(end, end)
    }
  }

  function renderView() {
    viewHost.textContent = ''
    if (state.loading) {
      viewHost.appendChild(buildLoadingView())
    } else if (!state.library) {
      viewHost.appendChild(buildLoadErrorView())
    } else if (state.view === 'phrase') {
      viewHost.appendChild(buildPhraseView())
    } else if (state.view === 'categories') {
      viewHost.appendChild(buildCategoriesView())
    } else if (state.view === 'backup') {
      viewHost.appendChild(buildBackupView())
    } else {
      viewHost.appendChild(buildListView())
    }
    renderNotices()
    applyFocus()
  }

  function refreshListRegion() {
    const region = viewHost.querySelector('[data-list-region]')
    if (!region || !state.library) return
    state.visible = searchPhrases(state.library, state.query, state.filterCategoryId)
    populateListRegion(region)
  }

  function syncSearchClear() {
    const clearButton = viewHost.querySelector('[data-search-clear]')
    if (clearButton) clearButton.hidden = state.query.length === 0
  }

  function clearSearch() {
    state.query = ''
    const input = viewHost.querySelector('[data-search]')
    if (input) input.value = ''
    syncSearchClear()
    refreshListRegion()
    if (input) input.focus()
  }

  function selectFilter(categoryId) {
    if (state.busy) return
    if (state.filterCategoryId === categoryId) return
    state.filterCategoryId = categoryId
    state.focusRequest = { attr: 'data-chip', value: categoryId }
    renderView()
  }

  function setBusyButton(button, label) {
    if (!button) return () => {}
    const original = button.textContent
    button.disabled = true
    button.setAttribute('aria-busy', 'true')
    if (label) button.textContent = label
    return () => {
      if (!button.isConnected) return
      button.disabled = false
      button.removeAttribute('aria-busy')
      button.textContent = original
    }
  }

  async function commitLibrary(next) {
    state.busy = true
    try {
      await store.commit(next)
      state.library = next
      state.memoryOnly = !isPersistent()
      state.loadError = null
    } finally {
      state.busy = false
    }
  }

  async function retryLoad() {
    if (state.busy || state.insertingId) return
    state.busy = true
    state.loading = true
    state.loadError = null
    renderView()
    try {
      const result = await store.load()
      state.library = result.library
      state.memoryOnly = !isPersistent()
      state.filterCategoryId = ALL_CATEGORY_ID
      state.query = ''
      state.view = 'list'
      state.loadError = null
      state.error = null
      state.status = { message: '已重新读取短语库。' }
      state.focusRequest = { attr: 'data-search' }
      state.loading = false
      state.busy = false
      renderView()
    } catch (error) {
      state.library = null
      state.loadError = errorText(error, '无法读取已保存的短语库。')
      state.loading = false
      state.busy = false
      renderView()
      restoreNoticeFocus()
    }
  }

  function openNewPhrase(preferredCategoryId = null) {
    if (state.busy || state.insertingId || !state.library) return
    const currentFilter = state.library.categories.find(
      (category) => category.id === state.filterCategoryId,
    )
    const preferred = preferredCategoryId
      ? state.library.categories.find((category) => category.id === preferredCategoryId)
      : null
    const fallback = state.library.categories[0]
    const categoryId = (preferred || currentFilter || fallback || {}).id || null
    state.view = 'phrase'
    state.editingPhraseId = null
    state.draft = { text: '', categoryId }
    state.editorError = null
    state.error = null
    state.status = null
    state.focusRequest = { attr: 'data-phrase-text' }
    renderView()
  }

  function openEditPhrase(phraseId) {
    if (state.busy || state.insertingId || !state.library) return
    const found = findPhrase(state.library, phraseId)
    if (!found) {
      state.error = { message: '这条短语已不存在，请返回列表刷新。' }
      renderNotices()
      return
    }
    state.view = 'phrase'
    state.editingPhraseId = phraseId
    state.draft = { text: found.phrase.text, categoryId: found.category.id }
    state.editorError = null
    state.error = null
    state.status = null
    state.focusRequest = { attr: 'data-phrase-text', selectEnd: true }
    renderView()
  }

  function cancelEditor() {
    if (state.busy) return
    const returnId = state.editingPhraseId
    state.view = 'list'
    state.editingPhraseId = null
    state.draft = { text: '', categoryId: null }
    state.editorError = null
    state.error = null
    state.status = null
    state.focusRequest = returnId
      ? { attr: 'data-phrase-insert', value: returnId, fallbackAttr: 'data-search' }
      : { attr: 'data-search' }
    renderView()
  }

  function showEditorError(error) {
    const field = parseErrorField(error)
    state.editorError = {
      field,
      message: errorText(error, '无法保存短语，请检查输入。'),
    }
    state.error = null
    state.status = null
    if (field === 'text') {
      state.focusRequest = { attr: 'data-phrase-text', selectEnd: true }
    } else if (field === 'category') {
      state.focusRequest = { attr: 'data-phrase-category' }
    } else {
      state.focusRequest = { attr: 'data-editor-form-error' }
    }
    renderView()
  }

  async function handleSavePhrase(button) {
    if (state.busy || state.insertingId || !state.library) return
    const wasEditing = Boolean(state.editingPhraseId)
    let result
    try {
      result = wasEditing
        ? updatePhrase(
            state.library,
            state.editingPhraseId,
            state.draft.text,
            state.draft.categoryId,
          )
        : addPhrase(state.library, state.draft.categoryId, state.draft.text)
    } catch (error) {
      showEditorError(error)
      return
    }

    const restore = setBusyButton(button, '保存中…')
    try {
      await commitLibrary(result.library)
      const savedId = result.phrase.id
      state.view = 'list'
      state.editingPhraseId = null
      state.draft = { text: '', categoryId: null }
      state.editorError = null
      state.query = ''
      state.filterCategoryId = ALL_CATEGORY_ID
      state.error = null
      state.status = { message: wasEditing ? '已更新短语。' : '已添加短语。' }
      state.focusRequest = {
        attr: 'data-phrase-insert',
        value: savedId,
        fallbackAttr: 'data-search',
      }
      renderView()
    } catch (error) {
      restore()
      state.status = null
      state.error = {
        message: `保存短语失败：${errorText(error, '请稍后重试。')} 当前输入已保留。`,
      }
      renderNotices()
    }
  }

  async function handleInsert(phraseId, button) {
    if (state.insertingId || state.busy || !state.library) return
    const found = findPhrase(state.library, phraseId)
    if (!found) {
      state.error = { message: '这条短语已不存在，请刷新列表后重试。' }
      renderNotices()
      return
    }
    state.insertingId = phraseId
    if (button) button.setAttribute('aria-busy', 'true')
    state.error = null
    state.status = { message: '正在插入…', busy: true }
    renderNotices()
    try {
      await insertPhrase(request, found.phrase.text)
      state.status = { message: '已插入到当前草稿。' }
    } catch (error) {
      state.status = null
      state.error = {
        message: `未确认插入。${errorText(error, '请稍后重试。')} 请检查草稿后再重试。`,
      }
    } finally {
      state.insertingId = null
      if (button && button.isConnected) button.removeAttribute('aria-busy')
      renderNotices()
    }
  }

  async function handleDeletePhrase(phraseId) {
    if (state.busy || state.insertingId || !state.library) return
    const before = state.library
    const index = state.visible.findIndex((item) => item.phraseId === phraseId)
    let result
    try {
      result = deletePhrase(state.library, phraseId)
    } catch (error) {
      state.status = null
      state.error = {
        message: `删除短语失败：${errorText(error, '请稍后重试。')} 短语仍保留。`,
      }
      renderNotices()
      return
    }

    try {
      await commitLibrary(result.library)
      const afterResults = searchPhrases(result.library, state.query, state.filterCategoryId)
      const nextTarget =
        afterResults.length > 0
          ? afterResults[Math.min(Math.max(index, 0), afterResults.length - 1)]
          : null
      state.error = null
      state.status = {
        message: '已删除短语。',
        action: {
          label: '撤销',
          run: async () => {
            if (state.busy || state.insertingId) return
            state.status = { message: '正在撤销…', busy: true }
            state.error = null
            renderNotices()
            restoreNoticeFocus()
            try {
              await commitLibrary(before)
              state.status = { message: '已恢复短语。' }
              state.focusRequest = {
                attr: 'data-phrase-insert',
                value: result.removed.phrase.id,
                fallbackAttr: 'data-search',
              }
              renderView()
            } catch (error) {
              state.status = null
              state.error = {
                message: `撤销失败：${errorText(error, '请稍后重试。')} 当前短语库未恢复。`,
              }
              renderNotices()
              restoreNoticeFocus()
            }
          },
        },
      }
      state.focusRequest = nextTarget
        ? {
            attr: 'data-phrase-insert',
            value: nextTarget.phraseId,
            fallbackAttr: 'data-search',
          }
        : { attr: 'data-search' }
      renderView()
    } catch (error) {
      state.status = null
      state.error = {
        message: `删除短语失败：${errorText(error, '请稍后重试。')} 短语仍保留。`,
      }
      renderNotices()
    }
  }

  function openCategories() {
    if (state.busy || state.insertingId || !state.library) return
    state.view = 'categories'
    state.manage = {
      addName: '',
      addError: null,
      editId: null,
      editName: '',
      editError: null,
      deleteId: null,
    }
    state.error = null
    state.status = null
    state.focusRequest = { attr: 'data-cat-add-input' }
    renderView()
  }

  function closeCategories() {
    if (state.busy) return
    state.view = 'list'
    state.error = null
    state.status = null
    state.focusRequest = { attr: 'data-manage-categories', fallbackAttr: 'data-search' }
    renderView()
  }

  function clearInlineError(errorEl, input) {
    if (errorEl) errorEl.textContent = ''
    if (input) input.removeAttribute('aria-invalid')
  }

  function showInlineError(errorEl, input, message) {
    if (errorEl) errorEl.textContent = message
    if (input) {
      input.setAttribute('aria-invalid', 'true')
      input.focus()
    }
  }

  async function handleAddCategory(button, input, errorEl) {
    if (state.busy || state.insertingId || !state.library) return
    const rawName = input ? input.value : state.manage.addName
    let result
    try {
      result = addCategory(state.library, rawName)
    } catch (error) {
      const message = errorText(error, '无法添加分类，请检查名称。')
      state.manage.addError = message
      showInlineError(errorEl, input, message)
      return
    }
    const restore = setBusyButton(button, '添加中…')
    try {
      await commitLibrary(result.library)
      state.manage.addName = ''
      state.manage.addError = null
      state.error = null
      state.status = { message: `已添加分类「${result.category.name}」。` }
      state.focusRequest = { attr: 'data-cat-add-input' }
      renderView()
    } catch (error) {
      restore()
      state.status = null
      state.error = {
        message: `添加分类失败：${errorText(error, '请稍后重试。')} 输入已保留。`,
      }
      renderNotices()
    }
  }

  function startEditCategory(category) {
    if (state.busy || state.insertingId) return
    state.manage.editId = category.id
    state.manage.editName = category.name
    state.manage.editError = null
    state.manage.deleteId = null
    state.focusRequest = { attr: 'data-cat-edit-input', value: category.id, selectEnd: true }
    renderView()
  }

  function cancelEditCategory(categoryId) {
    if (state.busy) return
    state.manage.editId = null
    state.manage.editName = ''
    state.manage.editError = null
    state.focusRequest = { attr: 'data-cat-edit', value: categoryId, fallbackAttr: 'data-cat-add-input' }
    renderView()
  }

  async function handleRenameCategory(button, categoryId, input, errorEl) {
    if (state.busy || state.insertingId || !state.library) return
    const rawName = input ? input.value : state.manage.editName
    let result
    try {
      result = renameCategory(state.library, categoryId, rawName)
    } catch (error) {
      const message = errorText(error, '无法保存分类名称。')
      state.manage.editError = message
      showInlineError(errorEl, input, message)
      return
    }
    const restore = setBusyButton(button, '保存中…')
    try {
      await commitLibrary(result.library)
      state.manage.editId = null
      state.manage.editName = ''
      state.manage.editError = null
      state.error = null
      state.status = { message: '已更新分类名称。' }
      state.focusRequest = {
        attr: 'data-cat-edit',
        value: categoryId,
        fallbackAttr: 'data-cat-add-input',
      }
      renderView()
    } catch (error) {
      restore()
      state.status = null
      state.error = {
        message: `保存分类名称失败：${errorText(error, '请稍后重试。')} 输入已保留。`,
      }
      renderNotices()
    }
  }

  function startDeleteCategory(categoryId) {
    if (state.busy || state.insertingId || !state.library) return
    if (state.library.categories.length <= 1) return
    state.manage.editId = null
    state.manage.editName = ''
    state.manage.editError = null
    state.manage.deleteId = categoryId
    state.focusRequest = { attr: 'data-cat-delete-cancel', value: categoryId }
    renderView()
  }

  function cancelDeleteCategory(categoryId) {
    if (state.busy) return
    state.manage.deleteId = null
    state.focusRequest = { attr: 'data-cat-delete', value: categoryId, fallbackAttr: 'data-cat-add-input' }
    renderView()
  }

  async function handleDeleteCategory(button, categoryId) {
    if (state.busy || state.insertingId || !state.library) return
    const categories = state.library.categories
    const deletedIndex = categories.findIndex((category) => category.id === categoryId)
    let result
    try {
      result = deleteCategory(state.library, categoryId)
    } catch (error) {
      state.status = null
      state.error = {
        message: `删除分类失败：${errorText(error, '请稍后重试。')}`,
      }
      renderNotices()
      return
    }
    const restore = setBusyButton(button, '删除中…')
    try {
      await commitLibrary(result.library)
      if (state.filterCategoryId === categoryId) {
        state.filterCategoryId = ALL_CATEGORY_ID
      }
      state.manage.deleteId = null
      state.error = null
      const remaining = result.library.categories
      const nextCategory =
        remaining.length > 0
          ? remaining[Math.min(Math.max(deletedIndex, 0), remaining.length - 1)]
          : null
      const count = result.removed.phraseCount
      state.status = {
        message:
          count > 0
            ? `已删除分类「${result.removed.category.name}」及其中 ${count} 条短语。`
            : `已删除分类「${result.removed.category.name}」。`,
      }
      state.focusRequest = nextCategory
        ? {
            attr: 'data-cat-edit',
            value: nextCategory.id,
            fallbackAttr: 'data-cat-add-input',
          }
        : { attr: 'data-cat-add-input' }
      renderView()
    } catch (error) {
      restore()
      state.status = null
      state.error = {
        message: `删除分类失败：${errorText(error, '请稍后重试。')} 分类与短语仍保留。`,
      }
      renderNotices()
    }
  }

  function openBackup() {
    if (state.busy || state.insertingId || !state.library) return
    state.view = 'backup'
    state.error = null
    state.status = null
    state.focusRequest = { attr: 'data-backup-back' }
    renderView()
  }

  function closeBackup() {
    if (state.busy) return
    state.view = 'list'
    state.error = null
    state.status = null
    state.focusRequest = { attr: 'data-open-backup', fallbackAttr: 'data-search' }
    renderView()
  }

  async function handleImport(button, textarea, errorEl) {
    if (state.busy || state.insertingId || !state.library) return
    const rawText = textarea ? textarea.value : state.importText
    let result
    try {
      result = importLibrary(state.library, rawText)
    } catch (error) {
      const message = errorText(error, '导入内容无效，请检查 JSON。')
      if (errorEl) errorEl.textContent = message
      if (textarea) {
        textarea.setAttribute('aria-invalid', 'true')
        textarea.focus()
      }
      return
    }

    const restore = setBusyButton(button, '导入中…')
    try {
      await commitLibrary(result.library)
      restore()
      state.importText = ''
      if (textarea) {
        textarea.value = ''
        textarea.removeAttribute('aria-invalid')
      }
      if (errorEl) errorEl.textContent = ''
      const exportTextarea = viewHost.querySelector('[data-export-text]')
      if (exportTextarea) exportTextarea.value = serializeLibrary(state.library)
      state.error = null
      const parts = []
      if (result.addedCategories > 0) parts.push(`新增 ${result.addedCategories} 个分类`)
      if (result.addedPhrases > 0) parts.push(`新增 ${result.addedPhrases} 条短语`)
      if (result.skippedDuplicates > 0) parts.push(`跳过 ${result.skippedDuplicates} 条重复短语`)
      state.status = {
        message: parts.length > 0 ? `导入完成：${parts.join('，')}。` : '没有新增内容，短语库未改变。',
      }
      renderNotices()
    } catch (error) {
      restore()
      state.status = null
      state.error = {
        message: `导入保存失败：${errorText(error, '请稍后重试。')} 当前短语库未改变。`,
      }
      renderNotices()
    }
  }

  function handleGlobalKeydown(event) {
    if (state.loading || state.view !== 'list') return
    const target = event.target
    if (!target || typeof target.matches !== 'function') return

    if (target.matches('[data-search]')) {
      if (ime.blocked(event)) return
      if (event.key === 'ArrowDown') {
        const first = viewHost.querySelector('[data-phrase-insert]')
        if (first) {
          event.preventDefault()
          first.focus()
        }
        return
      }
      if (event.key === 'Enter') {
        if (state.insertingId || state.busy) return
        const firstItem = state.visible[0]
        if (!firstItem) return
        event.preventDefault()
        const firstButton = viewHost.querySelector('[data-phrase-insert]')
        void handleInsert(firstItem.phraseId, firstButton)
        return
      }
      if (event.key === 'Escape' && state.query) {
        event.preventDefault()
        clearSearch()
      }
      return
    }

    if (target.matches('[data-phrase-insert]')) {
      if (ime.blocked(event)) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const buttons = Array.from(viewHost.querySelectorAll('[data-phrase-insert]'))
        if (buttons.length === 0) return
        const currentIndex = buttons.indexOf(target)
        if (currentIndex < 0) return
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        const nextIndex = (currentIndex + step + buttons.length) % buttons.length
        buttons[nextIndex].focus()
      }
    }
  }

  function buildLoadingView() {
    return el('section', { class: 'qp-view', 'aria-label': '快捷用语' }, [
      el('div', { class: 'qp-empty qp-state', role: 'status' }, [
        el('p', { class: 'qp-empty-desc', text: '正在读取短语库…' }),
      ]),
    ])
  }

  function buildLoadErrorView() {
    return el('section', { class: 'qp-view', 'aria-label': '快捷用语' }, [
      el('div', { class: 'qp-empty qp-state' }, [
        el('p', { class: 'qp-empty-title', text: '无法读取短语库' }),
        el('p', { class: 'qp-empty-desc', role: 'alert', text: state.loadError }),
        el('div', { class: 'qp-empty-actions' }, [
          el(
            'button',
            {
              type: 'button',
              class: 'btn subtle',
              'data-load-retry': '',
              onclick: () => void retryLoad(),
            },
            '重试读取',
          ),
        ]),
      ]),
    ])
  }

  function buildListView() {
    const library = state.library
    const total = countPhrases(library)
    state.visible = searchPhrases(library, state.query, state.filterCategoryId)

    const searchInput = el('input', {
      id: 'qp-search',
      class: 'qp-search-input',
      type: 'search',
      placeholder: '搜索短语或分类',
      'aria-label': '搜索短语或分类',
      'aria-controls': 'qp-list',
      autocomplete: 'off',
      spellcheck: 'false',
      'data-search': '',
      value: state.query,
      oninput: (event) => {
        state.query = event.currentTarget.value
        syncSearchClear()
        refreshListRegion()
      },
    })

    const clearButton = el(
      'button',
      {
        type: 'button',
        class: 'icon-btn qp-search-clear',
        'aria-label': '清除搜索',
        title: '清除搜索',
        'data-search-clear': '',
        hidden: state.query.length === 0,
        onclick: () => clearSearch(),
      },
      icon('x', 15),
    )

    const search = el('div', { class: 'qp-search', role: 'search' }, [
      el('span', { class: 'qp-search-ico' }, icon('search', 15)),
      searchInput,
      clearButton,
    ])

    const chips = [
      el(
        'button',
        {
          type: 'button',
          class: `qp-chip${state.filterCategoryId === ALL_CATEGORY_ID ? ' is-active' : ''}`,
          'aria-pressed': state.filterCategoryId === ALL_CATEGORY_ID ? 'true' : 'false',
          'data-chip': ALL_CATEGORY_ID,
          title: '全部',
          onclick: () => selectFilter(ALL_CATEGORY_ID),
        },
        '全部',
      ),
      ...library.categories.map((category) =>
        el(
          'button',
          {
            type: 'button',
            class: `qp-chip${state.filterCategoryId === category.id ? ' is-active' : ''}`,
            'aria-pressed': state.filterCategoryId === category.id ? 'true' : 'false',
            'data-chip': category.id,
            title: category.name,
            onclick: () => selectFilter(category.id),
          },
          category.name,
        ),
      ),
    ]

    const toolsRow = el('div', { class: 'qp-tools' }, [
      search,
      el('span', { class: 'qp-count', text: `${total} 条` }),
      el(
        'button',
        {
          type: 'button',
          class: 'btn subtle btn-sm qp-new-phrase',
          'aria-label': '新增短语',
          title: '新增短语',
          'data-new-phrase': '',
          onclick: () => openNewPhrase(),
        },
        [icon('plus', 13), '新增'],
      ),
    ])

    const catBar = el('div', { class: 'qp-cats', role: 'group', 'aria-label': '按分类筛选' }, chips)

    const listRegion = el('div', { id: 'qp-list', class: 'qp-list-scroll', 'data-list-region': '' })
    populateListRegion(listRegion)

    const footer = el('footer', { class: 'qp-foot' }, [
      el(
        'button',
        {
          type: 'button',
          class: 'btn ghost btn-sm qp-manage-cats',
          'data-manage-categories': '',
          onclick: () => openCategories(),
        },
        '管理分类',
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn ghost btn-sm qp-backup-open',
          'data-open-backup': '',
          onclick: () => openBackup(),
        },
        '导入 / 导出',
      ),
    ])

    return el('section', { class: 'qp-view', 'aria-label': '快捷用语' }, [
      el('div', { class: 'qp-top' }, [toolsRow, catBar]),
      listRegion,
      footer,
    ])
  }

  function populateListRegion(region) {
    region.textContent = ''
    const total = countPhrases(state.library)
    if (state.visible.length === 0) {
      region.appendChild(buildEmptyState(total))
      return
    }
    const showCategory =
      state.filterCategoryId === ALL_CATEGORY_ID || state.query.trim().length > 0
    const list = el('ul', { class: 'qp-list', 'aria-label': '短语列表' })
    for (const item of state.visible) {
      list.appendChild(buildPhraseItem(item, showCategory))
    }
    region.appendChild(list)
  }

  function buildPhraseItem(item, showCategory) {
    const busy = state.insertingId === item.phraseId
    const summary = summarize(item.text, 36)
    const insertButton = el(
      'button',
      {
        type: 'button',
        class: 'qp-phrase-insert',
        'data-phrase-insert': item.phraseId,
        'aria-busy': busy ? 'true' : null,
        onclick: (event) => {
          void handleInsert(item.phraseId, event.currentTarget)
        },
      },
      [
        el('span', { class: 'qp-sr-only', text: '插入到当前草稿：' }),
        showCategory ? el('span', { class: 'qp-phrase-cat', text: item.categoryName }) : null,
        el('span', { class: 'qp-phrase-text', text: item.text }),
      ],
    )
    const editButton = el(
      'button',
      {
        type: 'button',
        class: 'icon-btn qp-row-action',
        'data-phrase-edit': item.phraseId,
        'aria-label': `编辑短语：${summary}`,
        title: '编辑短语',
        onclick: () => openEditPhrase(item.phraseId),
      },
      icon('pencil', 15),
    )
    const deleteButton = el(
      'button',
      {
        type: 'button',
        class: 'icon-btn qp-row-action',
        'data-phrase-delete': item.phraseId,
        'aria-label': `删除短语：${summary}`,
        title: '删除短语',
        onclick: () => {
          void handleDeletePhrase(item.phraseId)
        },
      },
      icon('trash', 15),
    )
    return el('li', { class: 'qp-phrase' }, [
      insertButton,
      el('div', { class: 'qp-phrase-actions' }, [editButton, deleteButton]),
    ])
  }

  function buildEmptyState(total) {
    if (total === 0) {
      return el('div', { class: 'qp-empty' }, [
        el('p', { class: 'qp-empty-title', text: '还没有短语' }),
        el('p', { class: 'qp-empty-desc', text: '添加常用语后，点击即可插入当前草稿。' }),
        el('div', { class: 'qp-empty-actions' }, [
          el(
            'button',
            { type: 'button', class: 'btn subtle', onclick: () => openNewPhrase() },
            '新增短语',
          ),
        ]),
      ])
    }

    const query = state.query.trim()
    if (query) {
      const actions = []
      actions.push(
        el(
          'button',
          { type: 'button', class: 'btn subtle', onclick: () => clearSearch() },
          '清除搜索',
        ),
      )
      if (state.filterCategoryId !== ALL_CATEGORY_ID) {
        actions.push(
          el(
            'button',
            {
              type: 'button',
              class: 'btn ghost',
              onclick: () => selectFilter(ALL_CATEGORY_ID),
            },
            '查看全部分类',
          ),
        )
      }
      return el('div', { class: 'qp-empty' }, [
        el('p', { class: 'qp-empty-title', text: '没有找到匹配的短语' }),
        el('p', {
          class: 'qp-empty-desc',
          text: '试试其他关键词，或清空筛选。',
        }),
        el('div', { class: 'qp-empty-actions' }, actions),
      ])
    }

    const activeCategory = state.library.categories.find(
      (category) => category.id === state.filterCategoryId,
    )
    if (activeCategory) {
      return el('div', { class: 'qp-empty' }, [
        el('p', {
          class: 'qp-empty-title',
          text: `「${summarize(activeCategory.name, 24)}」里还没有短语`,
        }),
        el('p', { class: 'qp-empty-desc', text: '新增一条短语，或查看其他分类。' }),
        el('div', { class: 'qp-empty-actions' }, [
          el(
            'button',
            {
              type: 'button',
              class: 'btn subtle',
              onclick: () => openNewPhrase(activeCategory.id),
            },
            '在此分类新增短语',
          ),
          el(
            'button',
            {
              type: 'button',
              class: 'btn ghost',
              onclick: () => selectFilter(ALL_CATEGORY_ID),
            },
            '查看全部分类',
          ),
        ]),
      ])
    }

    return el('div', { class: 'qp-empty' }, [
      el('p', { class: 'qp-empty-title', text: '没有可显示的短语' }),
      el('p', { class: 'qp-empty-desc', text: '清除筛选或新增一条短语后再试。' }),
      el('div', { class: 'qp-empty-actions' }, [
        el(
          'button',
          { type: 'button', class: 'btn subtle', onclick: () => selectFilter(ALL_CATEGORY_ID) },
          '查看全部分类',
        ),
      ]),
    ])
  }

  function buildPhraseView() {
    const isEdit = Boolean(state.editingPhraseId)
    const categories = state.library.categories

    const categoryErrorEl = el('div', {
      class: 'qp-field-error',
      id: 'qp-phrase-category-error',
      role: 'alert',
    })
    const textErrorEl = el('div', {
      class: 'qp-field-error',
      id: 'qp-phrase-error',
      role: 'alert',
    })
    const formErrorEl = el(
      'div',
      {
        class: 'qp-field-error qp-form-error',
        id: 'qp-phrase-form-error',
        role: 'alert',
        tabindex: '-1',
        'data-editor-form-error': '',
      },
      '',
    )

    const select = el(
      'select',
      {
        id: 'qp-phrase-category',
        'data-phrase-category': '',
        'aria-describedby': 'qp-phrase-category-error',
      },
      categories.map((category) => el('option', { value: category.id, text: category.name })),
    )
    const validCategory = categories.some((category) => category.id === state.draft.categoryId)
    select.value = validCategory ? state.draft.categoryId : (categories[0] || {}).id || ''
    state.draft.categoryId = select.value || null

    const countEl = el('span', { class: 'qp-char-count', id: 'qp-phrase-count' })
    const textarea = el('textarea', {
      id: 'qp-phrase-text',
      'data-phrase-text': '',
      rows: 6,
      placeholder: '输入常用语，可换行；插入时会保留原有换行。',
      'aria-describedby': 'qp-phrase-hint qp-phrase-count qp-phrase-error',
      spellcheck: 'false',
    })
    textarea.value = state.draft.text

    const updateCount = () => {
      const length = textarea.value.length
      countEl.textContent = `${length} / ${LIMITS.maxPhraseChars}`
      countEl.classList.toggle('is-over', length > LIMITS.maxPhraseChars)
    }
    updateCount()

    const clearErrors = () => {
      state.editorError = null
      categoryErrorEl.textContent = ''
      textErrorEl.textContent = ''
      formErrorEl.textContent = ''
      select.removeAttribute('aria-invalid')
      textarea.removeAttribute('aria-invalid')
    }

    select.addEventListener('change', () => {
      state.draft.categoryId = select.value || null
      clearErrors()
    })
    textarea.addEventListener('input', () => {
      state.draft.text = textarea.value
      updateCount()
      clearErrors()
    })

    let saveButton
    textarea.addEventListener('keydown', (event) => {
      if (
        event.key === 'Enter' &&
        (event.ctrlKey || event.metaKey) &&
        !ime.blocked(event)
      ) {
        event.preventDefault()
        void handleSavePhrase(saveButton)
      }
    })

    if (state.editorError) {
      if (state.editorError.field === 'category') {
        categoryErrorEl.textContent = state.editorError.message
        select.setAttribute('aria-invalid', 'true')
      } else if (state.editorError.field === 'form') {
        formErrorEl.textContent = state.editorError.message
      } else {
        textErrorEl.textContent = state.editorError.message
        textarea.setAttribute('aria-invalid', 'true')
      }
    }

    saveButton = el(
      'button',
      {
        type: 'button',
        class: 'btn subtle',
        'data-save-phrase': '',
        onclick: (event) => {
          void handleSavePhrase(event.currentTarget)
        },
      },
      '保存短语',
    )

    const form = el('div', { class: 'qp-form' }, [
      el('div', { class: 'field' }, [
        el('label', { for: 'qp-phrase-category', text: '分类' }),
        select,
        categoryErrorEl,
      ]),
      el('div', { class: 'field' }, [
        el('div', { class: 'qp-label-row' }, [
          el('label', { for: 'qp-phrase-text', text: '短语内容' }),
          countEl,
        ]),
        textarea,
        el('div', {
          class: 'qp-field-hint',
          id: 'qp-phrase-hint',
          text: '点击短语会插入当前草稿，不会发送消息。Ctrl + Enter 保存。',
        }),
        textErrorEl,
      ]),
      formErrorEl,
      el('div', { class: 'qp-form-actions' }, [saveButton]),
    ])

    return el('section', { class: 'qp-view', 'aria-label': isEdit ? '编辑短语' : '新增短语' }, [
      el('header', { class: 'qp-subhead' }, [
        el(
          'button',
          {
            type: 'button',
            class: 'btn ghost',
            'data-cancel-editor': '',
            onclick: () => cancelEditor(),
          },
          '取消',
        ),
        el('h1', { class: 'qp-title', text: isEdit ? '编辑短语' : '新增短语' }),
      ]),
      el('div', { class: 'qp-scroll qp-pad' }, [form]),
    ])
  }

  function buildCategoriesView() {
    const onlyOne = state.library.categories.length <= 1

    const addErrorEl = el('div', {
      class: 'qp-field-error',
      id: 'qp-new-category-error',
      role: 'alert',
    })
    if (state.manage.addError) addErrorEl.textContent = state.manage.addError
    const addInput = el('input', {
      id: 'qp-new-category',
      type: 'text',
      placeholder: '例如：售后跟进',
      autocomplete: 'off',
      'aria-describedby': 'qp-new-category-error',
      'data-cat-add-input': '',
      value: state.manage.addName,
    })
    if (state.manage.addError) addInput.setAttribute('aria-invalid', 'true')
    addInput.addEventListener('input', () => {
      state.manage.addName = addInput.value
      state.manage.addError = null
      clearInlineError(addErrorEl, addInput)
    })
    const addButton = el(
      'button',
      {
        type: 'button',
        class: 'btn subtle',
        'data-cat-add': '',
        onclick: (event) => {
          void handleAddCategory(event.currentTarget, addInput, addErrorEl)
        },
      },
      '添加分类',
    )
    addInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !ime.blocked(event)) {
        event.preventDefault()
        void handleAddCategory(addButton, addInput, addErrorEl)
      }
    })

    const rows = []
    for (const category of state.library.categories) {
      if (state.manage.editId === category.id) {
        const editErrorEl = el('div', {
          class: 'qp-field-error',
          id: `qp-edit-category-error-${category.id}`,
          role: 'alert',
        })
        if (state.manage.editError) editErrorEl.textContent = state.manage.editError
        const editInput = el('input', {
          id: `qp-edit-category-${category.id}`,
          type: 'text',
          autocomplete: 'off',
          'aria-describedby': `qp-edit-category-error-${category.id}`,
          'data-cat-edit-input': category.id,
          value: state.manage.editName,
        })
        if (state.manage.editError) editInput.setAttribute('aria-invalid', 'true')
        editInput.addEventListener('input', () => {
          state.manage.editName = editInput.value
          state.manage.editError = null
          clearInlineError(editErrorEl, editInput)
        })
        const saveCategoryButton = el(
          'button',
          {
            type: 'button',
            class: 'btn subtle',
            'data-cat-edit-save': category.id,
            onclick: (event) => {
              void handleRenameCategory(event.currentTarget, category.id, editInput, editErrorEl)
            },
          },
          '保存名称',
        )
        editInput.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && !ime.blocked(event)) {
            event.preventDefault()
            void handleRenameCategory(saveCategoryButton, category.id, editInput, editErrorEl)
          }
        })
        rows.push(
          el('li', { class: 'qp-cat-item is-editing' }, [
            el('div', { class: 'field' }, [
              el('label', {
                class: 'qp-sr-only',
                for: `qp-edit-category-${category.id}`,
                text: '编辑分类名称',
              }),
              editInput,
              editErrorEl,
            ]),
            el('div', { class: 'qp-form-actions' }, [
              saveCategoryButton,
              el(
                'button',
                {
                  type: 'button',
                  class: 'btn ghost',
                  'data-cat-edit-cancel': category.id,
                  onclick: () => cancelEditCategory(category.id),
                },
                '取消',
              ),
            ]),
          ]),
        )
        continue
      }

      if (state.manage.deleteId === category.id) {
        const count = category.phrases.length
        const message =
          count > 0
            ? `删除分类「${category.name}」及其中 ${count} 条短语？此操作不可撤销。`
            : `删除分类「${category.name}」？此操作不可撤销。`
        rows.push(
          el('li', { class: 'qp-cat-item is-confirming' }, [
            el('p', { class: 'qp-confirm-text', text: message }),
            el('div', { class: 'qp-form-actions' }, [
              el(
                'button',
                {
                  type: 'button',
                  class: 'btn danger',
                  'data-cat-delete-confirm': category.id,
                  onclick: (event) => {
                    void handleDeleteCategory(event.currentTarget, category.id)
                  },
                },
                '删除分类',
              ),
              el(
                'button',
                {
                  type: 'button',
                  class: 'btn ghost',
                  'data-cat-delete-cancel': category.id,
                  onclick: () => cancelDeleteCategory(category.id),
                },
                '取消',
              ),
            ]),
          ]),
        )
        continue
      }

      rows.push(
        el('li', { class: 'qp-cat-item' }, [
          el('div', { class: 'qp-cat-main' }, [
            el('span', { class: 'qp-cat-name', text: category.name }),
            el('span', { class: 'qp-cat-count', text: `${category.phrases.length} 条短语` }),
          ]),
          el('div', { class: 'qp-cat-actions' }, [
            el(
              'button',
              {
                type: 'button',
                class: 'icon-btn qp-row-action',
                'data-cat-edit': category.id,
                'aria-label': `编辑分类：${category.name}`,
                title: '编辑分类',
                onclick: () => startEditCategory(category),
              },
              icon('pencil', 15),
            ),
            el(
              'button',
              {
                type: 'button',
                class: 'icon-btn qp-row-action',
                'data-cat-delete': category.id,
                'aria-label': `删除分类：${category.name}`,
                title: onlyOne ? '至少保留一个分类' : '删除分类',
                disabled: onlyOne,
                'aria-describedby': onlyOne ? 'qp-cat-floor' : null,
                onclick: () => startDeleteCategory(category.id),
              },
              icon('trash', 15),
            ),
          ]),
        ]),
      )
    }

    return el('section', { class: 'qp-view', 'aria-label': '分类管理' }, [
      el('header', { class: 'qp-subhead' }, [
        el(
          'button',
          {
            type: 'button',
            class: 'btn ghost',
            'data-categories-back': '',
            onclick: () => closeCategories(),
          },
          [icon('arrow-left', 14), '返回'],
        ),
        el('h1', { class: 'qp-title', text: '分类管理' }),
      ]),
      el('div', { class: 'qp-scroll qp-pad' }, [
        el('div', { class: 'qp-section' }, [
          el('div', { class: 'field' }, [
            el('label', { for: 'qp-new-category', text: '新建分类' }),
            el('div', { class: 'qp-inline-controls' }, [addInput, addButton]),
            addErrorEl,
          ]),
        ]),
        el('div', { class: 'qp-section' }, [
          el('div', { class: 'qp-section-title', text: '现有分类' }),
          el('ul', { class: 'qp-cat-list', 'aria-label': '现有分类' }, rows),
          onlyOne
            ? el('p', { class: 'qp-note', id: 'qp-cat-floor', text: '至少保留一个分类。' })
            : null,
        ]),
      ]),
    ])
  }

  function buildBackupView() {
    const exportTextarea = el('textarea', {
      id: 'qp-export-json',
      class: 'qp-json',
      rows: 7,
      readonly: true,
      spellcheck: 'false',
      'data-export-text': '',
    })
    exportTextarea.value = serializeLibrary(state.library)

    const copyStatusEl = el('p', {
      class: 'qp-field-hint',
      role: 'status',
      'data-copy-status': '',
    })

    function selectExport() {
      exportTextarea.focus()
      exportTextarea.select()
      if (typeof exportTextarea.setSelectionRange === 'function') {
        exportTextarea.setSelectionRange(0, exportTextarea.value.length)
      }
      copyStatusEl.textContent = '已选中全部 JSON 文本，请按 Ctrl+C 或 Cmd+C 复制。'
    }

    async function copyExport() {
      const text = exportTextarea.value
      if (window.parent !== window) {
        try {
          await request('copyText', { text })
          copyStatusEl.textContent = '已复制到剪贴板，请粘贴保存为本地 .json 文件。'
          return
        } catch (error) {
          if (!(error instanceof Error && error.message === '不支持的操作')) {
            selectExport()
            copyStatusEl.textContent = `复制未完成：${errorText(error, '宿主未能完成复制。')} 已选中全部文本，请按 Ctrl+C 或 Cmd+C 手动复制。`
            return
          }
        }
      }
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          throw new Error('clipboard unavailable')
        }
        await navigator.clipboard.writeText(text)
        copyStatusEl.textContent = '已复制到剪贴板，请粘贴保存为本地 .json 文件。'
      } catch {
        selectExport()
      }
    }

    const importErrorEl = el('div', {
      class: 'qp-field-error',
      id: 'qp-import-error',
      role: 'alert',
    })
    const fileStatusEl = el('span', {
      class: 'qp-field-hint qp-file-status',
      role: 'status',
      'data-file-status': '',
    })
    const importTextarea = el('textarea', {
      id: 'qp-import-json',
      class: 'qp-json',
      rows: 6,
      placeholder: '粘贴导出的 JSON，或先选择 .json 文件。',
      spellcheck: 'false',
      'aria-describedby': 'qp-import-hint qp-import-error',
      'data-import-text': '',
    })
    importTextarea.value = state.importText
    importTextarea.addEventListener('input', () => {
      state.importText = importTextarea.value
      importErrorEl.textContent = ''
      importTextarea.removeAttribute('aria-invalid')
    })

    const fileInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
      hidden: true,
      'data-import-file': '',
    })
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0]
      if (!file) return
      const name = summarize(file.name || '所选文件', 24)
      if (file.size > LIMITS.maxBytes) {
        importErrorEl.textContent = `文件「${name}」超过 128 KiB 上限，未读取。`
        fileStatusEl.textContent = ''
        fileInput.value = ''
        return
      }
      try {
        const text = await file.text()
        state.importText = text
        importTextarea.value = text
        importTextarea.removeAttribute('aria-invalid')
        importErrorEl.textContent = ''
        fileStatusEl.textContent = `已读取「${name}」，点击「校验并导入」合并到现有短语。`
      } catch (error) {
        importErrorEl.textContent = `读取文件失败：${errorText(error, '请重试或手动粘贴 JSON。')}`
        fileStatusEl.textContent = ''
      } finally {
        fileInput.value = ''
      }
    })

    const importButton = el(
      'button',
      {
        type: 'button',
        class: 'btn subtle',
        'data-import-action': '',
        onclick: (event) => {
          void handleImport(event.currentTarget, importTextarea, importErrorEl)
        },
      },
      '校验并导入',
    )
    importTextarea.addEventListener('keydown', (event) => {
      if (
        event.key === 'Enter' &&
        (event.ctrlKey || event.metaKey) &&
        !ime.blocked(event)
      ) {
        event.preventDefault()
        void handleImport(importButton, importTextarea, importErrorEl)
      }
    })

    return el('section', { class: 'qp-view', 'aria-label': '导入与导出' }, [
      el('header', { class: 'qp-subhead' }, [
        el(
          'button',
          {
            type: 'button',
            class: 'btn ghost',
            'data-backup-back': '',
            onclick: () => closeBackup(),
          },
          [icon('arrow-left', 14), '返回'],
        ),
        el('h1', { class: 'qp-title', text: '导入与导出' }),
      ]),
      el('div', { class: 'qp-scroll qp-pad' }, [
        el('section', { class: 'qp-section', 'aria-label': '导出备份' }, [
          el('div', { class: 'qp-section-title', text: '导出备份' }),
          el('p', {
            class: 'qp-field-hint',
            text: '复制下方 JSON 保存为本地 .json 文件。无法自动复制时，可先全选文本再手动复制。',
          }),
          el('div', { class: 'field' }, [
            el('label', { for: 'qp-export-json', text: '当前短语库 JSON（只读）' }),
            exportTextarea,
          ]),
          el('div', { class: 'qp-form-actions' }, [
            el(
              'button',
              { type: 'button', class: 'btn subtle', onclick: () => selectExport() },
              '全选文本',
            ),
            el(
              'button',
              { type: 'button', class: 'btn subtle', onclick: () => void copyExport() },
              '复制',
            ),
            window.parent === window && el('button', {
              type: 'button', class: 'btn subtle',
              onclick: () => downloadBackup('quick-phrases', exportTextarea.value),
            }, '下载 JSON'),
          ]),
          copyStatusEl,
        ]),
        el('section', { class: 'qp-section', 'aria-label': '导入 JSON' }, [
          el('div', { class: 'qp-section-title', text: '导入 JSON' }),
          el('p', {
            class: 'qp-field-hint',
            id: 'qp-import-hint',
            text: '校验通过后合并到现有短语，按分类名和短语内容去重；失败不会改动当前短语库。',
          }),
          el('div', { class: 'qp-file-row' }, [
            el(
              'button',
              {
                type: 'button',
                class: 'btn subtle',
                'data-import-file-button': '',
                onclick: () => fileInput.click(),
              },
              '选择 JSON 文件',
            ),
            fileInput,
          ]),
          fileStatusEl,
          el('div', { class: 'field' }, [
            el('label', { for: 'qp-import-json', text: '粘贴 JSON' }),
            importTextarea,
            importErrorEl,
          ]),
          el('div', { class: 'qp-form-actions' }, [
            importButton,
            el(
              'button',
              {
                type: 'button',
                class: 'btn ghost',
                onclick: () => {
                  state.importText = ''
                  importTextarea.value = ''
                  importTextarea.removeAttribute('aria-invalid')
                  importErrorEl.textContent = ''
                  fileStatusEl.textContent = ''
                  importTextarea.focus()
                },
              },
              '清空',
            ),
          ]),
        ]),
      ]),
    ])
  }

  async function init() {
    state.loading = true
    renderView()
    try {
      const result = await store.load()
      state.library = result.library
      state.memoryOnly = !isPersistent()
      state.loading = false
      state.focusRequest = { attr: 'data-search' }
    } catch (error) {
      state.library = null
      state.loading = false
      state.loadError = errorText(error, '无法读取已保存的短语库。')
      state.focusRequest = { attr: 'data-load-retry' }
    }
    state.view = 'list'
    renderView()
  }

  void init()
}
