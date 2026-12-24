import { jsonStore } from '../../../scripts/tier1/storage.js'

const store = jsonStore('quick-phrases')

export function load() {
  return store.load()
}

export function save(value) {
  return store.save(value)
}

export function isPersistent() {
  return store.persistent === true
}
