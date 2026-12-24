import {
  createDefaultLibrary,
  exportLibrary,
  parseStoredLibrary,
} from './model.js'

export const INSERT_INTENT = 'insertComposerText'

export async function insertPhrase(requestFn, text) {
  if (typeof requestFn !== 'function') {
    throw new TypeError('插入接口不可用。')
  }
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('短语内容为空，无法插入。')
  }
  return await requestFn(INSERT_INTENT, { text })
}

export function createLibraryRepository({ loadFn, saveFn } = {}) {
  if (typeof loadFn !== 'function' || typeof saveFn !== 'function') {
    throw new TypeError('存储接口不可用。')
  }
  return {
    async load() {
      const raw = await loadFn()
      if (raw === null || raw === undefined) {
        return { library: createDefaultLibrary(), seeded: true }
      }
      return { library: parseStoredLibrary(raw), seeded: false }
    },
    async save(library) {
      const payload = exportLibrary(library)
      await saveFn(payload)
      return payload
    },
  }
}

export function createLibraryStore({ loadFn, saveFn } = {}) {
  const repository = createLibraryRepository({ loadFn, saveFn })
  return {
    load() {
      return repository.load()
    },
    async commit(library) {
      await repository.save(library)
      return library
    },
  }
}

export function eventIsComposing(event) {
  return Boolean(
    event && (event.isComposing === true || event.keyCode === 229 || event.which === 229),
  )
}

export function createImeGuard(now = () => Date.now()) {
  let composing = false
  let endedAt = Number.NEGATIVE_INFINITY
  return {
    start() {
      composing = true
    },
    end() {
      composing = false
      endedAt = now()
    },
    reset() {
      composing = false
      endedAt = Number.NEGATIVE_INFINITY
    },
    isComposing() {
      return composing
    },
    blocked(event) {
      if (composing || eventIsComposing(event)) return true
      return now() - endedAt < 60
    },
  }
}
