import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ALL_CATEGORY_ID,
  LIMITS,
  LibraryError,
  addCategory,
  addPhrase,
  byteLength,
  createDefaultLibrary,
  deleteCategory,
  deletePhrase,
  exportLibrary,
  findPhrase,
  importLibrary,
  libraryByteSize,
  parseStoredLibrary,
  renameCategory,
  searchPhrases,
  serializeLibrary,
  updatePhrase,
} from '../src/model.js'

function totalPhrases(library) {
  return library.categories.reduce((sum, category) => sum + category.phrases.length, 0)
}

function categoryNamed(library, name) {
  const category = library.categories.find((item) => item.name === name)
  assert.ok(category, `missing category ${name}`)
  return category
}

test('default library provides the exact three categories and seven phrases', () => {
  const library = createDefaultLibrary()
  assert.equal(library.categories.length, 3)
  assert.equal(totalPhrases(library), 7)
  assert.deepEqual(
    library.categories.map((category) => category.name),
    ['方案与审查', '排障与验证', '协作与收口'],
  )
  assert.deepEqual(
    library.categories.map((category) => category.phrases.map((phrase) => phrase.text)),
    [
      [
        '请先查全仓已有公共底座和复用路径，再给出最小改动方案。',
        '请按 P1/P2/P3 逐行审查这段 diff，给出明确立场，不要模棱两可。',
        '请先对比方案复杂度和取舍，对齐后再动手改代码。',
      ],
      [
        '请基于真实运行日志或落盘样本定位根因，不要靠猜测写防御代码。',
        '请补齐覆盖真实边界的单测，跑通全量测试并汇报结果摘要。',
      ],
      [
        '请先用 3 句话说结论，再列关键改动和验证项。',
        '如果当前方向有风险或阻塞，请立即停下来说明，不要绕路硬做。',
      ],
    ],
  )
  const ids = new Set()
  for (const category of library.categories) {
    assert.ok(category.id)
    assert.equal(ids.has(category.id), false)
    ids.add(category.id)
    for (const phrase of category.phrases) {
      assert.ok(phrase.id)
      assert.equal(ids.has(phrase.id), false)
      ids.add(phrase.id)
      assert.equal(typeof phrase.text, 'string')
      assert.ok(phrase.text.length > 0)
    }
  }
  assert.equal(createDefaultLibrary().categories[0].id === library.categories[0].id, false)
})

test('category creation trims, collapses whitespace and rejects invalid or duplicate names', () => {
  const base = createDefaultLibrary()
  const before = base.categories.length
  const { library, category } = addCategory(base, '  售后   跟进  ')
  assert.equal(category.name, '售后 跟进')
  assert.deepEqual(category.phrases, [])
  assert.equal(library.categories.length, before + 1)
  assert.equal(base.categories.length, before)
  assert.equal(findPhrase(library, category.id), null)

  assert.throws(
    () => addCategory(library, '售后 跟进'),
    (error) => error instanceof LibraryError && error.code === 'duplicate_category',
  )
  assert.throws(
    () => addCategory(library, '   '),
    (error) => error instanceof LibraryError && error.code === 'category_empty',
  )
  assert.throws(
    () => addCategory(library, '分'.repeat(LIMITS.maxCategoryChars + 1)),
    (error) => error instanceof LibraryError && error.code === 'category_too_long',
  )

  const english = addCategory(library, 'Support')
  assert.throws(
    () => addCategory(english.library, ' support '),
    (error) => error instanceof LibraryError && error.code === 'duplicate_category',
  )
})

test('category rename and delete keep the library consistent', () => {
  const base = createDefaultLibrary()
  const target = base.categories[0]
  const renamed = renameCategory(base, target.id, '客户关怀')
  assert.equal(categoryNamed(renamed.library, '客户关怀').id, target.id)
  assert.equal(target.name, '方案与审查')
  assert.throws(
    () => renameCategory(renamed.library, target.id, '排障与验证'),
    (error) => error instanceof LibraryError && error.code === 'duplicate_category',
  )
  assert.throws(
    () => renameCategory(base, 'missing-id', '新名称'),
    (error) => error instanceof LibraryError && error.code === 'not_found',
  )

  const deleted = deleteCategory(base, target.id)
  assert.equal(deleted.removed.category.name, target.name)
  assert.equal(deleted.removed.phraseCount, target.phrases.length)
  assert.equal(deleted.library.categories.some((category) => category.id === target.id), false)
  assert.equal(base.categories.length, 3)

  let shrunk = base
  while (shrunk.categories.length > 1) {
    shrunk = deleteCategory(shrunk, shrunk.categories[0].id).library
  }
  assert.throws(
    () => deleteCategory(shrunk, shrunk.categories[0].id),
    (error) => error instanceof LibraryError && error.code === 'last_category',
  )
  assert.throws(
    () => deleteCategory(base, 'missing-id'),
    (error) => error instanceof LibraryError && error.code === 'not_found',
  )
})

test('phrases keep multiline text, reject duplicates and support edit and move', () => {
  const base = createDefaultLibrary()
  const target = base.categories[0]
  const other = base.categories[1]
  const raw = '  第一行\r\n  第二行\r\n\r\n第三行  '
  const added = addPhrase(base, target.id, raw)
  assert.equal(added.phrase.text, '第一行\n  第二行\n\n第三行')
  assert.equal(totalPhrases(added.library), totalPhrases(base) + 1)
  assert.equal(base.categories[0].phrases.length, target.phrases.length)

  assert.throws(
    () => addPhrase(added.library, target.id, raw),
    (error) => error instanceof LibraryError && error.code === 'duplicate_phrase',
  )
  assert.throws(
    () => addPhrase(added.library, target.id, ' \n '),
    (error) => error instanceof LibraryError && error.code === 'empty_phrase',
  )
  assert.throws(
    () => addPhrase(added.library, target.id, '字'.repeat(LIMITS.maxPhraseChars + 1)),
    (error) => error instanceof LibraryError && error.code === 'phrase_too_long',
  )
  assert.throws(
    () => addPhrase(added.library, 'missing-category', '新短语'),
    (error) => error instanceof LibraryError && error.code === 'category_missing',
  )

  const sameInOther = addPhrase(added.library, other.id, raw)
  assert.equal(sameInOther.category.id, other.id)

  const edited = updatePhrase(sameInOther.library, added.phrase.id, '更新后的\n多行内容')
  assert.equal(edited.phrase.id, added.phrase.id)
  assert.equal(edited.phrase.text, '更新后的\n多行内容')
  assert.equal(edited.category.id, target.id)

  const moved = updatePhrase(edited.library, added.phrase.id, '移动到协作分类', other.id)
  assert.equal(moved.category.id, other.id)
  assert.equal(moved.phrase.id, added.phrase.id)
  assert.equal(
    moved.library.categories.find((category) => category.id === target.id).phrases.some(
      (phrase) => phrase.id === added.phrase.id,
    ),
    false,
  )
  assert.throws(
    () => updatePhrase(moved.library, added.phrase.id, raw, other.id),
    (error) => error instanceof LibraryError && error.code === 'duplicate_phrase',
  )
  assert.throws(
    () => updatePhrase(moved.library, added.phrase.id, '内容', 'missing-category'),
    (error) => error instanceof LibraryError && error.code === 'category_missing',
  )
  assert.throws(
    () => updatePhrase(moved.library, 'missing-phrase', '内容'),
    (error) => error instanceof LibraryError && error.code === 'not_found',
  )

  const removed = deletePhrase(moved.library, added.phrase.id)
  assert.equal(removed.removed.phrase.id, added.phrase.id)
  assert.equal(removed.removed.phrase.text, '移动到协作分类')
  assert.equal(removed.removed.categoryId, other.id)
  assert.equal(findPhrase(removed.library, added.phrase.id), null)
  assert.equal(findPhrase(moved.library, added.phrase.id).phrase.text, '移动到协作分类')
  assert.throws(
    () => deletePhrase(moved.library, 'missing-phrase'),
    (error) => error instanceof LibraryError && error.code === 'not_found',
  )
})

test('search covers phrase text, category names, filters and multiline fragments', () => {
  const library = createDefaultLibrary()
  assert.equal(searchPhrases(library, '', ALL_CATEGORY_ID).length, totalPhrases(library))
  assert.equal(searchPhrases(library, '   ').length, totalPhrases(library))

  const byText = searchPhrases(library, ' 对齐 ')
  assert.equal(byText.length, 1)
  assert.match(byText[0].text, /对齐/)
  assert.equal(byText[0].categoryName, '方案与审查')

  const byCategory = searchPhrases(library, '排障')
  assert.equal(byCategory.length, 2)
  assert.ok(byCategory.every((item) => item.categoryName === '排障与验证'))

  const byDetail = searchPhrases(library, '根因')
  assert.equal(byDetail.length, 1)
  assert.equal(byDetail[0].categoryName, '排障与验证')

  const workId = categoryNamed(library, '方案与审查').id
  assert.equal(searchPhrases(library, '对齐', workId).length, 1)
  assert.equal(searchPhrases(library, '排障', workId).length, 0)
  assert.equal(searchPhrases(library, '不存在的词').length, 0)
  assert.equal(searchPhrases(library, '对齐', 'missing-category').length, 0)

  const withSupport = addCategory(library, 'Support').library
  const custom = addPhrase(
    withSupport,
    categoryNamed(withSupport, 'Support').id,
    'Please check the Follow-up item.',
  )
  assert.equal(searchPhrases(custom.library, 'follow-up').length, 1)
  assert.equal(searchPhrases(custom.library, 'SUPPORT').length, 1)
})

test('export strips internal ids and serialization stays parseable and bounded', () => {
  const library = createDefaultLibrary()
  const payload = exportLibrary(library)
  assert.equal(payload.version, 1)
  assert.equal(payload.categories.length, 3)
  assert.equal(Array.isArray(payload.categories[0].phrases), true)
  assert.equal(typeof payload.categories[0].phrases[0], 'string')
  assert.equal('id' in payload.categories[0], false)
  assert.equal(Object.keys(payload.categories[0]).sort().join(','), 'name,phrases')

  const text = serializeLibrary(library)
  assert.deepEqual(JSON.parse(text), payload)
  assert.equal(libraryByteSize(library), byteLength(text))
  assert.equal(JSON.stringify(payload).includes('phr_'), false)
  assert.equal(JSON.stringify(payload).includes('cat_'), false)
})

test('import merges by category name and phrase text with deduplication', () => {
  const base = createDefaultLibrary()
  const before = JSON.stringify(exportLibrary(base))
  const incoming = {
    version: 1,
    categories: [
      {
        name: ' 方案与审查 ',
        phrases: [
          '请先对比方案复杂度和取舍，对齐后再动手改代码。',
          '新短语',
          { text: '对象短语' },
          '新短语',
        ],
      },
      {
        name: '新分类',
        phrases: ['多行\n内容'],
      },
    ],
  }
  const result = importLibrary(base, JSON.stringify(incoming))
  assert.equal(result.addedCategories, 1)
  assert.equal(result.addedPhrases, 3)
  assert.equal(result.skippedDuplicates, 2)
  assert.equal(JSON.stringify(exportLibrary(base)), before)

  const work = categoryNamed(result.library, '方案与审查')
  assert.deepEqual(
    work.phrases.slice(-2).map((phrase) => phrase.text),
    ['新短语', '对象短语'],
  )
  assert.equal(categoryNamed(result.library, '新分类').phrases[0].text, '多行\n内容')

  const again = importLibrary(result.library, JSON.stringify(incoming))
  assert.equal(again.addedCategories, 0)
  assert.equal(again.addedPhrases, 0)
  assert.equal(again.skippedDuplicates, 5)
  assert.equal(totalPhrases(again.library), totalPhrases(result.library))

  const customBase = addCategory(base, 'Support').library
  const supportId = categoryNamed(customBase, 'Support').id
  const custom = addPhrase(customBase, supportId, 'Hello').library
  const caseMerged = importLibrary(
    custom,
    JSON.stringify({
      version: 1,
      categories: [{ name: ' support ', phrases: ['hello'] }],
    }),
  )
  assert.equal(caseMerged.addedCategories, 0)
  assert.equal(caseMerged.addedPhrases, 1)
  assert.equal(caseMerged.library.categories.filter((item) => item.name === 'Support').length, 1)
})

test('import rejects malformed, oversized, unsafe and invalid payloads transactionally', () => {
  const base = createDefaultLibrary()
  const exportsBefore = JSON.stringify(base)
  const badInputs = [
    ['', 'empty_json'],
    ['{not json', 'invalid_json'],
    ['[]', 'invalid_json'],
    [JSON.stringify({ version: 2, categories: [] }), 'unsupported_version'],
    [JSON.stringify({ version: 1, categories: [] }), 'empty_categories'],
    [JSON.stringify({ version: 1, categories: [{ name: '', phrases: [] }] }), 'category_empty'],
    [JSON.stringify({ version: 1, categories: [{ name: 'x', phrases: 'nope' }] }), 'invalid_phrase'],
    [
      JSON.stringify({ version: 1, categories: [{ name: 'x', phrases: [123] }] }),
      'invalid_phrase',
    ],
    [
      JSON.stringify({ version: 1, categories: [{ name: 'x', phrases: ['  '] }] }),
      'empty_phrase',
    ],
    [
      JSON.stringify({
        version: 1,
        categories: [{ name: 'x', phrases: ['字'.repeat(LIMITS.maxPhraseChars + 1)] }],
      }),
      'phrase_too_long',
    ],
  ]
  for (const [raw, code] of badInputs) {
    assert.throws(
      () => importLibrary(base, raw),
      (error) => error instanceof LibraryError && error.code === code,
      `expected ${code}`,
    )
  }
  assert.throws(
    () => importLibrary(base, ' '.repeat(LIMITS.maxBytes + 1)),
    (error) => error instanceof LibraryError && error.code === 'too_large',
  )
  assert.deepEqual(base, JSON.parse(exportsBefore))
})

test('import blocks prototype pollution keys and leaves Object.prototype intact', () => {
  const base = createDefaultLibrary()
  const payloads = [
    '{"version":1,"categories":[{"name":"x","phrases":["ok"]}],"__proto__":{"polluted":true}}',
    '{"version":1,"__proto__":{"polluted":true},"categories":[{"name":"x","phrases":["ok"]}]}',
    '{"version":1,"categories":[{"name":"x","phrases":[{"text":"ok","__proto__":{"polluted":true}}]}]}',
    '{"version":1,"categories":[{"name":"x","phrases":["ok"],"constructor":{"prototype":{"polluted":true}}}]}',
    '{"version":1,"categories":[{"name":"x","phrases":["ok"],"prototype":{"polluted":true}}]}',
  ]
  for (const raw of payloads) {
    assert.throws(
      () => importLibrary(base, raw),
      (error) => error instanceof LibraryError && error.code === 'unsafe_json',
    )
  }
  assert.equal(Object.prototype.polluted, undefined)
  assert.equal({}.polluted, undefined)

  const parsedUnsafe = JSON.parse(
    '{"version":1,"categories":[{"name":"x","phrases":["ok"]}],"__proto__":{"polluted":true}}',
  )
  assert.throws(
    () => parseStoredLibrary(parsedUnsafe),
    (error) => error instanceof LibraryError && error.code === 'unsafe_json',
  )
  assert.equal(Object.prototype.polluted, undefined)
})

test('library byte limit and single phrase limit are enforced without mutating input', () => {
  const start = createDefaultLibrary()
  let library = start
  let limitError = null
  let accepted = 0
  for (let i = 0; i < 80; i += 1) {
    try {
      const text = `${i}`.padEnd(LIMITS.maxPhraseChars, '中')
      library = addPhrase(library, library.categories[0].id, text).library
      accepted += 1
    } catch (error) {
      limitError = error
      break
    }
  }
  assert.ok(limitError instanceof LibraryError)
  assert.equal(limitError.code, 'limit_exceeded')
  assert.ok(accepted > 0)
  assert.ok(libraryByteSize(library) <= LIMITS.maxBytes)
  const snapshot = JSON.stringify(exportLibrary(library))
  assert.throws(
    () => addPhrase(library, library.categories[0].id, '新'.padEnd(LIMITS.maxPhraseChars, '中')),
    (error) => error instanceof LibraryError && error.code === 'limit_exceeded',
  )
  assert.equal(JSON.stringify(exportLibrary(library)), snapshot)

  const oversized = {
    categories: [
      {
        id: 'c',
        name: 'x',
        phrases: Array.from({ length: 50 }, (_, index) => ({
          id: `p${index}`,
          text: `${index}`.padEnd(LIMITS.maxPhraseChars, '中'),
        })),
      },
    ],
  }
  assert.throws(
    () => serializeLibrary(oversized),
    (error) => error instanceof LibraryError && error.code === 'limit_exceeded',
  )
})

test('library capacity is 128 KiB of UTF-8 JSON including structure', () => {
  assert.equal(LIMITS.maxBytes, 128 * 1024)
  const build = (lastText) => ({
    categories: [
      {
        id: 'cat',
        name: '分类',
        phrases: [
          ...Array.from({ length: 5 }, (_, index) => ({
            id: `p${index}`,
            text: '中'.repeat(LIMITS.maxPhraseChars),
          })),
          { id: 'p5', text: lastText },
        ],
      },
    ],
  })
  const base = build('x')
  const baseWithoutLast = {
    categories: [
      {
        id: 'cat',
        name: '分类',
        phrases: base.categories[0].phrases.slice(0, 5),
      },
    ],
  }
  const wrapperBytes =
    libraryByteSize(base) - libraryByteSize(baseWithoutLast) - byteLength('x')
  const remaining = LIMITS.maxBytes - libraryByteSize(baseWithoutLast) - wrapperBytes
  assert.ok(remaining > 0 && remaining <= LIMITS.maxPhraseChars * 3)
  const fittingText =
    '中'.repeat(Math.floor(remaining / 3)) + 'a'.repeat(remaining % 3)
  assert.ok(fittingText.length <= LIMITS.maxPhraseChars)
  const atLimit = build(fittingText)
  assert.equal(libraryByteSize(atLimit), LIMITS.maxBytes)
  assert.equal(byteLength(serializeLibrary(atLimit)), LIMITS.maxBytes)
  assert.throws(
    () => serializeLibrary(build(`${fittingText}a`)),
    (error) => error instanceof LibraryError && error.code === 'limit_exceeded',
  )
})

test('stored library parsing validates payload and regenerates fresh ids', () => {
  const base = createDefaultLibrary()
  const payload = exportLibrary(base)
  const loaded = parseStoredLibrary(payload)
  assert.deepEqual(exportLibrary(loaded), payload)
  assert.equal(loaded.categories[0].id === base.categories[0].id, false)
  assert.notEqual(loaded.categories[0].phrases[0].id, base.categories[0].phrases[0].id)

  assert.throws(
    () => parseStoredLibrary(null),
    (error) => error instanceof LibraryError && error.code === 'invalid_stored',
  )
  assert.throws(
    () => parseStoredLibrary({ version: 1, categories: [] }),
    (error) => error instanceof LibraryError && error.code === 'empty_categories',
  )
  assert.throws(
    () => parseStoredLibrary({ version: 1, categories: [{ name: 'x', phrases: [1] }] }),
    (error) => error instanceof LibraryError && error.code === 'invalid_phrase',
  )
})
