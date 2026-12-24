import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDefaultLibrary, exportLibrary, LibraryError } from '../src/model.js'
import {
  INSERT_INTENT,
  createImeGuard,
  createLibraryStore,
  eventIsComposing,
  insertPhrase,
} from '../src/runtime.js'

test('insertPhrase requests only insertComposerText with the exact multiline text', async () => {
  const calls = []
  const text = '第一行\n  第二行\n\n第三行'
  const result = await insertPhrase(async (intent, fields) => {
    calls.push({ intent, fields })
    return { inserted: true }
  }, text)
  assert.deepEqual(result, { inserted: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].intent, INSERT_INTENT)
  assert.equal(calls[0].intent, 'insertComposerText')
  assert.deepEqual(calls[0].fields, { text })
  assert.equal(calls[0].fields.text, text)
  assert.equal(calls.some((call) => call.intent === 'sendMessage'), false)
})

test('insertPhrase surfaces host failures and rejects empty input without calling host', async () => {
  const failure = new Error('composer unavailable')
  let calls = 0
  await assert.rejects(
    () =>
      insertPhrase(async () => {
        calls += 1
        throw failure
      }, '待插入短语'),
    (error) => error === failure,
  )
  assert.equal(calls, 1)

  let untouched = 0
  const requestFn = async () => {
    untouched += 1
  }
  await assert.rejects(() => insertPhrase(requestFn, ''), /为空/)
  await assert.rejects(() => insertPhrase(requestFn, null), /为空/)
  await assert.rejects(() => insertPhrase(null, '文本'), /不可用/)
  assert.equal(untouched, 0)
})

test('store loads defaults when storage is empty and validates stored JSON payloads', async () => {
  let saved
  const emptyStore = createLibraryStore({
    loadFn: async () => null,
    saveFn: async (payload) => {
      saved = payload
    },
  })
  const empty = await emptyStore.load()
  assert.equal(empty.seeded, true)
  assert.equal(empty.library.categories.length, 3)
  assert.ok(empty.library.categories[0].phrases.length > 0)

  const base = createDefaultLibrary()
  const raw = exportLibrary(base)
  const rawSnapshot = JSON.stringify(raw)
  const storedStore = createLibraryStore({
    loadFn: async () => raw,
    saveFn: async () => {},
  })
  const stored = await storedStore.load()
  assert.equal(stored.seeded, false)
  assert.deepEqual(exportLibrary(stored.library), exportLibrary(base))
  assert.equal(JSON.stringify(raw), rawSnapshot)
  assert.notEqual(stored.library.categories[0].id, base.categories[0].id)
  assert.equal(saved, undefined)

  const corruptStore = createLibraryStore({
    loadFn: async () => ({ version: 1, categories: [] }),
    saveFn: async () => {},
  })
  await assert.rejects(
    () => corruptStore.load(),
    (error) => error instanceof LibraryError && error.code === 'empty_categories',
  )

  const unsafeStore = createLibraryStore({
    loadFn: async () =>
      JSON.parse(
        '{"version":1,"categories":[{"name":"x","phrases":["ok"]}],"__proto__":{"polluted":true}}',
      ),
    saveFn: async () => {},
  })
  await assert.rejects(
    () => unsafeStore.load(),
    (error) => error instanceof LibraryError && error.code === 'unsafe_json',
  )
  assert.equal(Object.prototype.polluted, undefined)

  const brokenStore = createLibraryStore({
    loadFn: async () => {
      throw new Error('storage offline')
    },
    saveFn: async () => {},
  })
  await assert.rejects(() => brokenStore.load(), /storage offline/)
})

test('store persists plain export payloads and never swallows save failures', async () => {
  const savedPayloads = []
  const store = createLibraryStore({
    loadFn: async () => null,
    saveFn: async (payload) => {
      savedPayloads.push(payload)
    },
  })
  const library = createDefaultLibrary()
  const committed = await store.commit(library)
  assert.equal(committed, library)
  assert.equal(savedPayloads.length, 1)
  const payload = savedPayloads[0]
  assert.equal(payload.version, 1)
  assert.equal(payload.categories.length, 3)
  assert.equal(typeof payload.categories[0].phrases[0], 'string')
  assert.equal('id' in payload.categories[0], false)
  assert.equal(Object.prototype.hasOwnProperty.call(payload, '__proto__'), false)
  assert.equal(Object.keys(payload).includes('__proto__'), false)
  assert.ok(Array.isArray(payload.categories))

  const failure = new Error('quota exceeded')
  const failingStore = createLibraryStore({
    loadFn: async () => null,
    saveFn: async () => {
      throw failure
    },
  })
  await assert.rejects(() => failingStore.commit(library), (error) => error === failure)
})

test('IME guard blocks shortcuts during composition and right after compositionend', () => {
  let now = 1000
  const guard = createImeGuard(() => now)
  assert.equal(guard.isComposing(), false)
  assert.equal(guard.blocked({ key: 'Enter' }), false)

  guard.start()
  assert.equal(guard.isComposing(), true)
  assert.equal(guard.blocked({ key: 'Enter' }), true)
  assert.equal(guard.blocked({ key: 'ArrowDown' }), true)

  guard.end()
  assert.equal(guard.isComposing(), false)
  assert.equal(guard.blocked({ key: 'Enter' }), true)
  now = 1020
  assert.equal(guard.blocked({ key: 'Enter' }), true)
  now = 1059
  assert.equal(guard.blocked({ key: 'Enter' }), true)
  now = 1060
  assert.equal(guard.blocked({ key: 'Enter' }), false)

  assert.equal(guard.blocked({ key: 'Enter', isComposing: true }), true)
  assert.equal(guard.blocked({ key: 'Enter', keyCode: 229 }), true)
  assert.equal(guard.blocked({ key: 'Enter', which: 229 }), true)
  assert.equal(eventIsComposing({ keyCode: 229 }), true)
  assert.equal(eventIsComposing({ isComposing: true }), true)
  assert.equal(eventIsComposing({ key: 'Enter' }), false)
  assert.equal(eventIsComposing(null), false)

  guard.reset()
  assert.equal(guard.blocked({ key: 'Enter' }), false)
})
