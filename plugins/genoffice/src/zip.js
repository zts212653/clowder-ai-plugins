// OOXML uses regular ZIP (stored or deflate). Bound both declared and actual
// inflation; never extract a path to disk or trust local header sizes.
const MiB = 1024 * 1024
export const maxFile = 32 * MiB
const maxPart = 16 * MiB
const maxTotal = 64 * MiB
const invalid = () => {
  throw new Error('压缩包无效或使用了不支持的 ZIP 格式。')
}
const oversized = () => {
  throw new Error('文档过大，请拆分文档后再打开。')
}
const utf8 = new TextDecoder('utf-8', { fatal: true })

const table = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0)
  return i
})

function crc32(bytes) {
  let crc = -1
  for (const n of bytes) crc = (crc >>> 8) ^ table[(crc ^ n) & 255]
  return ~crc >>> 0
}

async function transform(bytes, stream, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader()
  const parts = []
  let length = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    length += value.length
    if (length > limit) {
      await reader.cancel()
      oversized()
    }
    parts.push(value)
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer())
}

export async function unpack(bytes) {
  if (bytes.length > maxFile) oversized()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const u16 = (p) => view.getUint16(p, true)
  const u32 = (p) => view.getUint32(p, true)
  let end = bytes.length - 22
  while (end >= Math.max(0, bytes.length - 65557) && u32(end) !== 0x06054b50) end--
  if (
    end < 0 ||
    u32(end) !== 0x06054b50 ||
    end + 22 + u16(end + 20) !== bytes.length ||
    u32(end + 4) ||
    u16(end + 8) !== u16(end + 10)
  )
    invalid()
  const count = u16(end + 10)
  const start = u32(end + 16)
  if (count > 2048 || start + u32(end + 12) !== end) invalid()

  const entries = new Map()
  let p = start,
    total = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || u32(p) !== 0x02014b50) invalid()
    const flags = u16(p + 8),
      method = u16(p + 10)
    const crc = u32(p + 16),
      packed = u32(p + 20),
      size = u32(p + 24)
    const len = u16(p + 28),
      local = u32(p + 42)
    const name = utf8.decode(bytes.subarray(p + 46, p + 46 + len))
    p += 46 + len + u16(p + 30) + u16(p + 32)
    if (
      p > end ||
      flags & ~0x80e ||
      ![0, 8].includes(method) ||
      !len ||
      len > 512 ||
      entries.has(name) ||
      /(^\/|[\\:\x00-\x1f]|(?:^|\/)\.{1,2}(?:\/|$)|\/\/)/.test(name)
    )
      invalid()
    if (
      local + 30 + len > start ||
      u32(local) !== 0x04034b50 ||
      u16(local + 6) !== flags ||
      u16(local + 8) !== method ||
      u16(local + 26) !== len ||
      utf8.decode(bytes.subarray(local + 30, local + 30 + len)) !== name
    )
      invalid()
    const offset = local + 30 + len + u16(local + 28)
    if (offset + packed > start || (!method && size !== packed)) invalid()
    total += size
    if (size > maxPart || total > maxTotal) oversized()
    entries.set(name, {
      name,
      local,
      offset,
      size,
      method,
      crc,
      data: bytes.subarray(offset, offset + packed),
    })
  }
  if (p !== end) invalid()
  let previous = 0
  for (const item of [...entries.values()].sort((a, b) => a.local - b.local)) {
    if (item.local < previous) invalid()
    previous = item.offset + item.data.length
    const raw = item.method
      ? await transform(item.data, new DecompressionStream('deflate-raw'), item.size)
      : item.data
    if (raw.length !== item.size || crc32(raw) !== item.crc) invalid()
    item.raw = raw
  }
  return entries
}

// Rebuild headers with no ambiguous extra fields, keep every other part's
// compressed bytes verbatim. The input array and archive are never mutated.
export async function withDocument(entries, xml) {
  const replacement = new TextEncoder().encode(xml)
  if (replacement.length > maxPart) oversized()
  const data = await transform(replacement, new CompressionStream('deflate-raw'), maxPart)
  const parts = [],
    directory = []
  let offset = 0,
    length = 0
  for (const entry of entries.values()) {
    const doc = entry.name === 'word/document.xml'
    const bytes = doc ? data : entry.data
    const name = new TextEncoder().encode(entry.name)
    const header = new DataView(new ArrayBuffer(46))
    header.setUint32(0, 0x02014b50, true)
    header.setUint16(4, 20, true)
    header.setUint16(6, 20, true)
    header.setUint16(8, 0x800, true)
    header.setUint16(10, doc ? 8 : entry.method, true)
    header.setUint16(14, 33, true)
    header.setUint32(16, doc ? crc32(replacement) : entry.crc, true)
    header.setUint32(20, bytes.length, true)
    header.setUint32(24, doc ? replacement.length : entry.size, true)
    header.setUint16(28, name.length, true)
    header.setUint32(42, offset, true)
    const local = new Uint8Array(30)
    local.set([0x50, 0x4b, 3, 4])
    local.set(new Uint8Array(header.buffer, 6, 26), 4)
    parts.push(local, name, bytes)
    directory.push(header.buffer, name)
    offset += 30 + name.length + bytes.length
    length += 46 + name.length
  }
  if (offset + length + 22 > maxFile) oversized()
  const trailer = new DataView(new ArrayBuffer(22))
  trailer.setUint32(0, 0x06054b50, true)
  trailer.setUint16(8, entries.size, true)
  trailer.setUint16(10, entries.size, true)
  trailer.setUint32(12, length, true)
  trailer.setUint32(16, offset, true)
  return new Uint8Array(await new Blob([...parts, ...directory, trailer.buffer]).arrayBuffer())
}
