import { bridge } from './bridge.js'

const MAX_STATE_BYTES = 128 * 1024
const UNSUPPORTED = '不支持的操作'
const encoder = new TextEncoder()

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseState(raw) {
  return raw === null ? null : JSON.parse(raw)
}

export function jsonStore(id) {
  const key = 'clowder.plugin.' + id + '.v1'
  const standalone = window.parent === window
  const request = standalone ? null : bridge('readPluginState', 'writePluginState')
  let memoryRaw = null
  let memoryOnly = false
  let persistent = true

  async function load() {
    if (standalone) {
      const raw = localStorage.getItem(key)
      return parseState(raw)
    }
    if (memoryOnly) return parseState(memoryRaw)
    let result
    try {
      result = await request('readPluginState')
    } catch (error) {
      if (error instanceof Error && error.message === UNSUPPORTED) {
        memoryOnly = true
        persistent = false
        return parseState(memoryRaw)
      }
      throw error
    }
    if (
      !isRecord(result) ||
      !Object.prototype.hasOwnProperty.call(result, 'value') ||
      (result.value !== null && typeof result.value !== 'string')
    )
      throw new Error('宿主返回的插件状态格式无效。', { cause: result })
    const value = parseState(result.value)
    memoryRaw = result.value
    persistent = true
    return value
  }

  async function save(value) {
    if (value !== null && !isRecord(value))
      throw new TypeError('插件状态必须是对象或 null。')
    const raw = value === null ? null : JSON.stringify(value)
    if (raw !== null) {
      if (typeof raw !== 'string') throw new TypeError('插件状态无法序列化。')
      if (encoder.encode(raw).byteLength > MAX_STATE_BYTES)
        throw new RangeError('插件状态超过 128 KiB 上限。')
    }
    if (standalone) {
      if (raw === null) localStorage.removeItem(key)
      else localStorage.setItem(key, raw)
      return
    }
    if (memoryOnly) {
      memoryRaw = raw
      return
    }
    let result
    try {
      result = await request('writePluginState', { value: raw })
    } catch (error) {
      if (error instanceof Error && error.message === UNSUPPORTED) {
        memoryOnly = true
        persistent = false
        memoryRaw = raw
        return
      }
      throw error
    }
    if (result !== null)
      throw new Error('宿主返回的插件状态结果无效。', { cause: result })
    memoryRaw = raw
    persistent = true
  }

  return {
    load,
    save,
    get persistent() {
      return persistent
    },
  }
}

// W5 omits allow-downloads. Only the standalone library/ledger can create a
// local file. The frame always has a selectable, read-only JSON alternative.
export function downloadBackup(name, json) {
  if (window.parent !== window) return
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
