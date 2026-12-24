export const LIMITS = Object.freeze({
  maxBytes: 128 * 1024,
  maxPhraseChars: 8000,
  maxCategoryChars: 40,
})

export const SCHEMA_VERSION = 1
export const ALL_CATEGORY_ID = 'all'

export class LibraryError extends Error {
  constructor(code, message, field = null) {
    super(message)
    this.name = 'LibraryError'
    this.code = code
    this.field = field
  }
}

const encoder = new TextEncoder()
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DEFAULT_CATEGORIES = Object.freeze([
  Object.freeze({
    name: '方案与审查',
    phrases: Object.freeze([
      '请先查全仓已有公共底座和复用路径，再给出最小改动方案。',
      '请按 P1/P2/P3 逐行审查这段 diff，给出明确立场，不要模棱两可。',
      '请先对比方案复杂度和取舍，对齐后再动手改代码。',
    ]),
  }),
  Object.freeze({
    name: '排障与验证',
    phrases: Object.freeze([
      '请基于真实运行日志或落盘样本定位根因，不要靠猜测写防御代码。',
      '请补齐覆盖真实边界的单测，跑通全量测试并汇报结果摘要。',
    ]),
  }),
  Object.freeze({
    name: '协作与收口',
    phrases: Object.freeze([
      '请先用 3 句话说结论，再列关键改动和验证项。',
      '如果当前方向有风险或阻塞，请立即停下来说明，不要绕路硬做。',
    ]),
  }),
])

let idSequence = 0

function createId(prefix) {
  idSequence += 1
  return `${prefix}_${Date.now().toString(36)}_${idSequence.toString(36)}`
}

export function byteLength(value) {
  return encoder.encode(String(value)).length
}

export function charLength(value) {
  return Array.from(String(value)).length
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n?/g, '\n')
}

export function normalizePhraseText(text) {
  return normalizeLineEndings(text).trim()
}

export function normalizeCategoryName(name) {
  return name.replace(/\s+/g, ' ').trim()
}

function categoryKey(name) {
  return name.toLowerCase()
}

function validateCategoryName(rawName) {
  if (typeof rawName !== 'string') {
    throw new LibraryError('invalid_category', '分类名称必须是文本。', 'category')
  }
  const name = normalizeCategoryName(rawName)
  if (!name) {
    throw new LibraryError('category_empty', '分类名称不能为空。', 'category')
  }
  if (charLength(name) > LIMITS.maxCategoryChars) {
    throw new LibraryError(
      'category_too_long',
      `分类名称不能超过 ${LIMITS.maxCategoryChars} 个字符。`,
      'category',
    )
  }
  return name
}

function validatePhraseText(rawText) {
  if (typeof rawText !== 'string') {
    throw new LibraryError('invalid_phrase', '短语内容必须是文本。', 'text')
  }
  const text = normalizePhraseText(rawText)
  if (!text) {
    throw new LibraryError('empty_phrase', '短语内容不能为空。', 'text')
  }
  // PluginSlotFrame checks the JavaScript string length (UTF-16 units).
  if (text.length > LIMITS.maxPhraseChars) {
    throw new LibraryError(
      'phrase_too_long',
      `单条短语不能超过 ${LIMITS.maxPhraseChars} 个字符。`,
      'text',
    )
  }
  return text
}

function cloneLibrary(library) {
  return {
    categories: library.categories.map((category) => ({
      id: category.id,
      name: category.name,
      phrases: category.phrases.map((phrase) => ({
        id: phrase.id,
        text: phrase.text,
      })),
    })),
  }
}

export function createDefaultLibrary() {
  return {
    categories: DEFAULT_CATEGORIES.map((category) => ({
      id: createId('cat'),
      name: category.name,
      phrases: category.phrases.map((text) => ({
        id: createId('phr'),
        text,
      })),
    })),
  }
}

export function exportLibrary(library) {
  return {
    version: SCHEMA_VERSION,
    categories: library.categories.map((category) => ({
      name: category.name,
      phrases: category.phrases.map((phrase) => phrase.text),
    })),
  }
}

function exportJsonRaw(library) {
  return JSON.stringify(exportLibrary(library), null, 2)
}

export function libraryByteSize(library) {
  return byteLength(exportJsonRaw(library))
}

function assertLibraryWithinLimit(library) {
  if (libraryByteSize(library) > LIMITS.maxBytes) {
    throw new LibraryError(
      'limit_exceeded',
      '短语库超过 128 KiB 上限，请删除部分短语或缩短内容。',
      'form',
    )
  }
}

export function serializeLibrary(library) {
  const text = exportJsonRaw(library)
  if (byteLength(text) > LIMITS.maxBytes) {
    throw new LibraryError(
      'limit_exceeded',
      '短语库超过 128 KiB 上限，请删除部分短语或缩短内容。',
      'form',
    )
  }
  return text
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function assertNoForbiddenKeys(root) {
  const stack = [root]
  const seen = new WeakSet()
  while (stack.length > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object' || seen.has(value)) continue
    seen.add(value)
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new LibraryError('unsafe_json', 'JSON 含有不允许的字段，已拒绝导入。')
      }
      const child = value[key]
      if (child && typeof child === 'object') stack.push(child)
    }
  }
}

function parsePayload(root) {
  assertNoForbiddenKeys(root)
  if (!isPlainObject(root)) {
    throw new LibraryError('invalid_json', 'JSON 顶层必须是一个对象。')
  }
  if (!hasOwn(root, 'version') || root.version !== SCHEMA_VERSION) {
    throw new LibraryError(
      'unsupported_version',
      `仅支持 version 为 ${SCHEMA_VERSION} 的短语库 JSON。`,
    )
  }
  if (!Array.isArray(root.categories) || root.categories.length === 0) {
    throw new LibraryError('empty_categories', 'JSON 中没有可导入的分类。')
  }

  const categories = []
  for (let i = 0; i < root.categories.length; i += 1) {
    const rawCategory = root.categories[i]
    if (!isPlainObject(rawCategory)) {
      throw new LibraryError('invalid_category', `第 ${i + 1} 个分类格式无效。`)
    }

    let name
    try {
      name = validateCategoryName(hasOwn(rawCategory, 'name') ? rawCategory.name : undefined)
    } catch (error) {
      if (error instanceof LibraryError) {
        throw new LibraryError(error.code, `第 ${i + 1} 个分类：${error.message}`, error.field)
      }
      throw error
    }

    const rawPhrases = hasOwn(rawCategory, 'phrases') ? rawCategory.phrases : undefined
    if (!Array.isArray(rawPhrases)) {
      throw new LibraryError('invalid_phrase', `分类「${name}」的 phrases 必须是数组。`)
    }

    const phrases = []
    for (let j = 0; j < rawPhrases.length; j += 1) {
      const item = rawPhrases[j]
      let rawText
      if (typeof item === 'string') {
        rawText = item
      } else if (isPlainObject(item) && hasOwn(item, 'text')) {
        rawText = item.text
      } else {
        throw new LibraryError(
          'invalid_phrase',
          `分类「${name}」第 ${j + 1} 条短语必须是文本。`,
        )
      }

      try {
        phrases.push(validatePhraseText(rawText))
      } catch (error) {
        if (error instanceof LibraryError) {
          throw new LibraryError(
            error.code,
            `分类「${name}」第 ${j + 1} 条短语：${error.message}`,
            error.field,
          )
        }
        throw error
      }
    }

    categories.push({ name, phrases })
  }
  return categories
}

export function parseImportJson(rawText) {
  if (typeof rawText !== 'string') {
    throw new LibraryError('invalid_json', '导入内容必须是 JSON 文本。')
  }
  if (rawText.length > LIMITS.maxBytes || byteLength(rawText) > LIMITS.maxBytes) {
    throw new LibraryError('too_large', '导入内容超过 128 KiB 上限，请精简后再试。')
  }
  if (!rawText.trim()) {
    throw new LibraryError('empty_json', '请粘贴或选择要导入的 JSON。')
  }

  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new LibraryError('invalid_json', 'JSON 格式无法解析，请检查内容。')
  }
  return parsePayload(parsed)
}

function mergeCategories(baseLibrary, incomingCategories) {
  const library = cloneLibrary(baseLibrary)
  const byName = new Map(library.categories.map((category) => [categoryKey(category.name), category]))
  let addedCategories = 0
  let addedPhrases = 0
  let skippedDuplicates = 0

  for (const incoming of incomingCategories) {
    const key = categoryKey(incoming.name)
    let target = byName.get(key)
    if (!target) {
      target = { id: createId('cat'), name: incoming.name, phrases: [] }
      library.categories.push(target)
      byName.set(key, target)
      addedCategories += 1
    }

    const seenPhrases = new Set(target.phrases.map((phrase) => phrase.text))
    for (const text of incoming.phrases) {
      if (seenPhrases.has(text)) {
        skippedDuplicates += 1
        continue
      }
      target.phrases.push({ id: createId('phr'), text })
      seenPhrases.add(text)
      addedPhrases += 1
    }
  }

  return { library, addedCategories, addedPhrases, skippedDuplicates }
}

export function importLibrary(currentLibrary, rawText) {
  const incomingCategories = parseImportJson(rawText)
  const result = mergeCategories(currentLibrary, incomingCategories)
  assertLibraryWithinLimit(result.library)
  return result
}

export function parseStoredLibrary(raw) {
  if (!isPlainObject(raw)) {
    throw new LibraryError('invalid_stored', '已保存的短语库格式无效。')
  }
  let rawText
  try {
    rawText = JSON.stringify(raw)
  } catch {
    throw new LibraryError('invalid_stored', '已保存的短语库无法读取。')
  }
  if (byteLength(rawText) > LIMITS.maxBytes) {
    throw new LibraryError('too_large', '已保存的短语库超过 128 KiB 上限。')
  }
  const incomingCategories = parsePayload(raw)
  const result = mergeCategories({ categories: [] }, incomingCategories)
  assertLibraryWithinLimit(result.library)
  return result.library
}

function cloneForMutation(library) {
  return cloneLibrary(library)
}

export function findPhrase(library, phraseId) {
  for (const category of library.categories) {
    for (const phrase of category.phrases) {
      if (phrase.id === phraseId) return { category, phrase }
    }
  }
  return null
}

export function addCategory(library, rawName) {
  const name = validateCategoryName(rawName)
  const key = categoryKey(name)
  if (library.categories.some((category) => categoryKey(category.name) === key)) {
    throw new LibraryError('duplicate_category', `分类「${name}」已存在。`, 'category')
  }
  const category = { id: createId('cat'), name, phrases: [] }
  const next = cloneForMutation(library)
  next.categories.push(category)
  assertLibraryWithinLimit(next)
  return { library: next, category }
}

export function renameCategory(library, categoryId, rawName) {
  const name = validateCategoryName(rawName)
  const index = library.categories.findIndex((category) => category.id === categoryId)
  if (index < 0) {
    throw new LibraryError('not_found', '要编辑的分类不存在。', 'category')
  }
  const key = categoryKey(name)
  if (library.categories.some((category, i) => i !== index && categoryKey(category.name) === key)) {
    throw new LibraryError('duplicate_category', `分类「${name}」已存在。`, 'category')
  }
  const next = cloneForMutation(library)
  next.categories[index].name = name
  assertLibraryWithinLimit(next)
  return { library: next, category: next.categories[index] }
}

export function deleteCategory(library, categoryId) {
  if (library.categories.length <= 1) {
    throw new LibraryError('last_category', '至少保留一个分类。', 'category')
  }
  const index = library.categories.findIndex((category) => category.id === categoryId)
  if (index < 0) {
    throw new LibraryError('not_found', '要删除的分类不存在。', 'category')
  }
  const removed = library.categories[index]
  const next = cloneForMutation(library)
  next.categories.splice(index, 1)
  return {
    library: next,
    removed: {
      category: { id: removed.id, name: removed.name },
      phraseCount: removed.phrases.length,
    },
  }
}

export function addPhrase(library, categoryId, rawText) {
  const text = validatePhraseText(rawText)
  const index = library.categories.findIndex((category) => category.id === categoryId)
  if (index < 0) {
    throw new LibraryError('category_missing', '请选择有效的分类。', 'category')
  }
  if (library.categories[index].phrases.some((phrase) => phrase.text === text)) {
    throw new LibraryError('duplicate_phrase', '该分类中已有相同短语。', 'text')
  }
  const phrase = { id: createId('phr'), text }
  const next = cloneForMutation(library)
  const category = next.categories[index]
  category.phrases.push(phrase)
  assertLibraryWithinLimit(next)
  return { library: next, category, phrase }
}

export function updatePhrase(library, phraseId, rawText, categoryId = null) {
  const text = validatePhraseText(rawText)
  let sourceCategoryIndex = -1
  let sourcePhraseIndex = -1
  for (let i = 0; i < library.categories.length; i += 1) {
    const phraseIndex = library.categories[i].phrases.findIndex((phrase) => phrase.id === phraseId)
    if (phraseIndex >= 0) {
      sourceCategoryIndex = i
      sourcePhraseIndex = phraseIndex
      break
    }
  }
  if (sourceCategoryIndex < 0) {
    throw new LibraryError('not_found', '要编辑的短语不存在。', 'text')
  }

  let targetCategoryIndex = sourceCategoryIndex
  if (categoryId !== null && categoryId !== undefined) {
    targetCategoryIndex = library.categories.findIndex((category) => category.id === categoryId)
    if (targetCategoryIndex < 0) {
      throw new LibraryError('category_missing', '请选择有效的分类。', 'category')
    }
  }

  const targetPhrases = library.categories[targetCategoryIndex].phrases
  const duplicate = targetPhrases.some((phrase, index) => {
    if (targetCategoryIndex === sourceCategoryIndex && index === sourcePhraseIndex) return false
    return phrase.text === text
  })
  if (duplicate) {
    throw new LibraryError('duplicate_phrase', '该分类中已有相同短语。', 'text')
  }

  const next = cloneForMutation(library)
  if (targetCategoryIndex === sourceCategoryIndex) {
    next.categories[sourceCategoryIndex].phrases[sourcePhraseIndex].text = text
  } else {
    const [moved] = next.categories[sourceCategoryIndex].phrases.splice(sourcePhraseIndex, 1)
    moved.text = text
    next.categories[targetCategoryIndex].phrases.push(moved)
  }
  assertLibraryWithinLimit(next)
  const phraseIndex = next.categories[targetCategoryIndex].phrases.findIndex(
    (phrase) => phrase.id === phraseId,
  )
  return {
    library: next,
    category: next.categories[targetCategoryIndex],
    phrase: next.categories[targetCategoryIndex].phrases[phraseIndex],
  }
}

export function deletePhrase(library, phraseId) {
  let categoryIndex = -1
  let phraseIndex = -1
  for (let i = 0; i < library.categories.length; i += 1) {
    const index = library.categories[i].phrases.findIndex((phrase) => phrase.id === phraseId)
    if (index >= 0) {
      categoryIndex = i
      phraseIndex = index
      break
    }
  }
  if (categoryIndex < 0) {
    throw new LibraryError('not_found', '要删除的短语不存在。', 'text')
  }

  const category = library.categories[categoryIndex]
  const removedPhrase = category.phrases[phraseIndex]
  const next = cloneForMutation(library)
  next.categories[categoryIndex].phrases.splice(phraseIndex, 1)
  return {
    library: next,
    removed: {
      categoryId: category.id,
      index: phraseIndex,
      phrase: { id: removedPhrase.id, text: removedPhrase.text },
    },
  }
}

export function searchPhrases(library, query = '', categoryId = ALL_CATEGORY_ID) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const results = []
  for (const category of library.categories) {
    if (categoryId !== ALL_CATEGORY_ID && category.id !== categoryId) continue
    const categoryMatches = Boolean(needle) && category.name.toLowerCase().includes(needle)
    for (const phrase of category.phrases) {
      const textMatches = !needle || phrase.text.toLowerCase().includes(needle)
      if (!needle || textMatches || categoryMatches) {
        results.push({
          categoryId: category.id,
          categoryName: category.name,
          phraseId: phrase.id,
          text: phrase.text,
        })
      }
    }
  }
  return results
}
