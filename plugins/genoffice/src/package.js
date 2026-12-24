import { unpack, withDocument } from './zip.js'

const reject = (message) => {
  throw new Error(message)
}
const utf8 = new TextDecoder('utf-8', { fatal: true })

function parse(bytes) {
  const text = utf8.decode(bytes)
  if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text)) reject('文档包含不受支持的外部声明。')
  const xml = new DOMParser().parseFromString(text, 'application/xml')
  if (xml.getElementsByTagNameNS('*', 'parsererror').length) reject('文档 XML 有误，无法预览。')
  const all = xml.getElementsByTagName('*')
  if (all.length > 250000) reject('文档结构过于复杂，请拆分文档。')
  // Renderers walk shape, table and run trees recursively.
  const depths = new WeakMap()
  for (const el of all) {
    const depth = (depths.get(el.parentNode) ?? 0) + 1
    if (depth > 80) reject('文档嵌套过深。')
    depths.set(el, depth)
  }
  return xml
}

function internalPath(base, target) {
  if (!target || /[\\:#?\x00-\x1f]|^\/\//.test(target)) return null
  const stack = target.startsWith('/') ? [] : base.split('/').slice(0, -1)
  for (const part of target.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!stack.length) return null
      stack.pop()
    } else stack.push(part)
  }
  return stack.join('/')
}

export async function readPackage(bytes) {
  const entries = await unpack(bytes)
  const docs = new Map(),
    links = new Map(),
    images = new Map()
  let nodes = 0
  function xml(path) {
    if (!entries.has(path)) return null
    if (!docs.has(path)) {
      const doc = parse(entries.get(path).raw)
      nodes += doc.getElementsByTagName('*').length
      if (nodes > 600000) reject('文档结构过于复杂，请拆分文档。')
      docs.set(path, doc)
    }
    return docs.get(path)
  }

  for (const name of entries.keys()) {
    // Presentation writers often include an empty ppt/embeddings/ directory.
    if (name.endsWith('/') && entries.get(name).size === 0) continue
    if (/(^|\/)(vbaProject[^/]*|activeX|macrosheets|embeddings|_xmlsignatures)(\/|$)/i.test(name))
      reject('不支持含宏、嵌入对象或数字签名的文档。')
  }
  const types = xml('[Content_Types].xml')
  if (!types || types.documentElement.localName !== 'Types') reject('缺少 Office 内容类型。')
  for (const node of types.documentElement.children) {
    if (/macroEnabled|vbaProject|activeX|oleObject/i.test(node.getAttribute('ContentType')))
      reject('不能打开含活动内容的文档。')
  }

  function related(part, id) {
    if (!id) return null
    if (!links.has(part)) {
      const path = part.replace(/[^/]*$/, (file) => '_rels/' + file + '.rels')
      const rels = new Map()
      for (const r of xml(path)?.documentElement.children ?? []) {
        if (
          r.localName !== 'Relationship' ||
          (r.hasAttribute('TargetMode') && r.getAttribute('TargetMode') !== 'Internal')
        )
          continue
        const target = internalPath(part, r.getAttribute('Target'))
        if (entries.has(target)) rels.set(r.getAttribute('Id'), target)
      }
      links.set(part, rels)
    }
    return links.get(part).get(id) ?? null
  }

  function image(path) {
    if (images.has(path)) return images.get(path)
    const data = entries.get(path)?.raw
    if (!data || data.length > 6 * 1024 * 1024 || images.size >= 100) return null
    const png = [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => data[i] === b)
    const jpeg = data[0] === 255 && data[1] === 216 && data[2] === 255
    if (!png && !jpeg) return null
    let str = ''
    for (let i = 0; i < data.length; i += 8192) str += String.fromCharCode(...data.subarray(i, i + 8192))
    const url = 'data:image/' + (png ? 'png' : 'jpeg') + ';base64,' + btoa(str)
    images.set(path, url)
    return url
  }

  async function replaceXml(path, doc) {
    if (path !== 'word/document.xml' || !entries.has(path) || doc.documentElement.localName !== 'document')
      reject('只能导出 Word 文档的修订副本。')
    const serialized = new XMLSerializer().serializeToString(doc)
    return withDocument(entries, serialized)
  }
  return { xml, related, image, replaceXml }
}
