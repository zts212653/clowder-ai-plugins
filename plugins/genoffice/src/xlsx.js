// Read-only XLSX preview: bounded sparse sheet model, workbook rels, shared
// strings/styles, cached formula values, search, and paginated interaction.

const MAX_ROWS = 1048576
const MAX_COLS = 16384
const MAX_CELLS = 60000
const MAX_SHARED_STRINGS = 200000
const MAX_STYLES = 20000
const MAX_SHEETS = 100
const MAX_TEXT = 12000
const PAGE_SIZE = 25
const COL_PAGE_SIZE = 40
const MAX_VISIBLE_COLS = 60
const ROW_GAP_LIMIT = 60
const REL_NS = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
]
const SVG_NS = 'http://www.w3.org/2000/svg'
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const KIND_LABELS = { text: '文本', number: '数字', date: '日期', bool: '布尔', error: '错误', empty: '空' }

const BUILTIN_FORMATS = {
  0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%',
  11: '0.00E+00', 12: '# ?/?', 13: '# ??/??', 14: 'm/d/yy', 15: 'd-mmm-yy', 16: 'd-mmm',
  17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss',
  22: 'm/d/yy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 45: 'mm:ss',
  46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0', 49: '@',
}
const DATE_BUILTIN_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
])
for (let id = 27; id <= 36; id++) {
  BUILTIN_FORMATS[id] = id === 32 ? 'h"时"mm"分"' : id === 33 ? 'h"时"mm"分"ss"秒"' : 'yyyy-mm-dd'
}
for (let id = 50; id <= 58; id++) BUILTIN_FORMATS[id] = 'yyyy-mm-dd'

function fail(message) { throw new Error(message) }
function messageOf(error, fallback) {
  const message = error && typeof error.message === 'string' ? error.message : ''
  return /[\u4e00-\u9fff]/.test(message) ? message : fallback
}
function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}
function firstChild(node, name) {
  if (!node) return null
  for (const child of node.children) if (child.localName === name) return child
  return null
}
function isTrue(value) {
  return value === '1' || (typeof value === 'string' && /^true$/i.test(value.trim()))
}
function parseNonNegativeInt(raw) {
  if (typeof raw !== 'string' || !/^[0-9]{1,9}$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}
function parsePositiveInt(raw) {
  if (typeof raw !== 'string' || !/^[0-9]{1,8}$/.test(raw)) return null
  const value = Number(raw)
  return value >= 1 ? value : null
}
function clampText(value) {
  if (typeof value !== 'string') return { text: '', truncated: false }
  if (value.length <= MAX_TEXT) return { text: value, truncated: false }
  let end = MAX_TEXT
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return { text: value.slice(0, end), truncated: true }
}
function colName(col) {
  let name = ''
  let n = col
  while (n > 0) {
    const rem = (n - 1) % 26
    name = String.fromCharCode(65 + rem) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}
function parseCellRef(ref) {
  if (typeof ref !== 'string' || ref.length > 12) return null
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})$/.exec(ref.trim())
  if (!match) return null
  let col = 0
  for (const ch of match[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64)
  const row = Number(match[2])
  if (col < 1 || col > MAX_COLS || row < 1 || row > MAX_ROWS) return null
  return { col, row }
}
function relsPath(part) {
  const slash = part.lastIndexOf('/')
  return (slash < 0 ? '' : part.slice(0, slash + 1)) + '_rels/' + part.slice(slash + 1) + '.rels'
}
function relationshipId(el) {
  for (const ns of REL_NS) {
    const value = el.getAttributeNS(ns, 'id')
    if (value) return value
  }
  const attrs = el.attributes
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]
    if (attr.localName === 'id' && /relationships/i.test(attr.namespaceURI || '')) return attr.value
  }
  return el.getAttribute('r:id') || null
}
function readRels(pkg, part) {
  const rels = new Map()
  const doc = pkg.xml(relsPath(part))
  if (!doc || !doc.documentElement) return rels
  for (const child of doc.documentElement.children) {
    if (child.localName !== 'Relationship') continue
    const id = child.getAttribute('Id')
    const type = (child.getAttribute('Type') || '').trim()
    const mode = child.getAttribute('TargetMode')
    if (id && (!mode || mode === 'Internal')) rels.set(id, { type })
  }
  return rels
}
function findRelPath(pkg, part, rels, suffix) {
  for (const [id, rel] of rels) {
    if (rel.type === suffix || rel.type.endsWith('/' + suffix)) {
      const path = pkg.related(part, id)
      if (path) return path
    }
  }
  return null
}
function loadWorkbook(pkg) {
  let wbPath = null
  let wbDoc = null
  const rootDoc = pkg.xml('_rels/.rels')
  if (rootDoc && rootDoc.documentElement) {
    for (const child of rootDoc.documentElement.children) {
      if (child.localName !== 'Relationship') continue
      const type = child.getAttribute('Type') || ''
      if (!type.endsWith('/officeDocument')) continue
      if ((child.getAttribute('TargetMode') || '').toLowerCase() === 'external') continue
      const id = child.getAttribute('Id')
      const path = id ? pkg.related('', id) : null
      if (!path) continue
      const doc = pkg.xml(path)
      if (doc && doc.documentElement && doc.documentElement.localName === 'workbook') {
        wbPath = path; wbDoc = doc; break
      }
    }
  }
  if (!wbDoc) {
    const doc = pkg.xml('xl/workbook.xml')
    if (doc && doc.documentElement && doc.documentElement.localName === 'workbook') {
      wbPath = 'xl/workbook.xml'; wbDoc = doc
    } else if (doc) fail('工作簿结构无效，无法预览。')
    else fail('缺少 Excel 工作簿内容，无法预览。')
  }
  const root = wbDoc.documentElement
  const rels = readRels(pkg, wbPath)
  const pr = firstChild(root, 'workbookPr')
  const date1904 = pr ? isTrue(pr.getAttribute('date1904')) : false
  const sheetsEl = firstChild(root, 'sheets')
  const sheets = []
  if (sheetsEl) {
    for (const sheetEl of sheetsEl.children) {
      if (sheetEl.localName !== 'sheet') continue
      if (sheets.length >= MAX_SHEETS) fail('工作表数量过多，无法预览。')
      const rawName = sheetEl.getAttribute('name')
      const name = rawName && rawName.trim() ? clampText(rawName).text : '工作表 ' + (sheets.length + 1)
      const relId = relationshipId(sheetEl)
      let path = null
      if (relId) {
        try { path = pkg.related(wbPath, relId) } catch { path = null }
      }
      sheets.push({ name, path })
    }
  }
  if (!sheets.length) fail('工作簿中没有工作表。')
  const styles = loadStyles(pkg, wbPath, rels)
  const shared = loadSharedStrings(pkg, wbPath, rels)
  return { sheets, styles, shared, date1904 }
}
function loadSharedStrings(pkg, wbPath, rels) {
  let path = findRelPath(pkg, wbPath, rels, 'sharedStrings')
  let doc = path ? pkg.xml(path) : null
  if (!doc) doc = pkg.xml('xl/sharedStrings.xml')
  const strings = []
  if (!doc || !doc.documentElement || doc.documentElement.localName !== 'sst') return strings
  for (const child of doc.documentElement.children) {
    if (child.localName !== 'si') continue
    if (strings.length >= MAX_SHARED_STRINGS) fail('共享字符串过多，无法预览。')
    strings.push(parseRichText(child))
  }
  return strings
}
function parseRichText(node) {
  let out = ''
  let truncated = false
  const append = text => {
    if (!text || truncated) return
    if (out.length + text.length <= MAX_TEXT) { out += text; return }
    let end = Math.max(0, MAX_TEXT - out.length)
    if (end > 0) {
      const code = text.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    out += text.slice(0, end)
    truncated = true
  }
  for (const child of node.children) {
    if (child.localName === 't') append(child.textContent || '')
    else if (child.localName === 'r') {
      for (const part of child.children) if (part.localName === 't') append(part.textContent || '')
    }
  }
  return { text: out, truncated }
}
function cleanFormatForDetection(code) {
  let out = ''
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (ch === ';') break
    if (ch === '"') {
      i++
      while (i < code.length) {
        if (code[i] === '"') {
          if (code[i + 1] === '"') { i += 2; continue }
          break
        }
        i++
      }
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === '_' || ch === '*') { i++; continue }
    if (ch === '[') {
      const end = code.indexOf(']', i + 1)
      if (end < 0) break
      const inside = code.slice(i + 1, end)
      if (/^(h+|m+|s+)$/i.test(inside)) out += inside
      i = end
      continue
    }
    out += ch
  }
  return out
}
function isDateFormatCode(code) {
  if (typeof code !== 'string' || !code.trim()) return false
  return /[ymdhs]/i.test(cleanFormatForDetection(code))
}
function loadStyles(pkg, wbPath, rels) {
  let path = findRelPath(pkg, wbPath, rels, 'styles')
  let doc = path ? pkg.xml(path) : null
  if (!doc) doc = pkg.xml('xl/styles.xml')
  const styles = { xfs: [] }
  if (!doc || !doc.documentElement || doc.documentElement.localName !== 'styleSheet') return styles
  const root = doc.documentElement
  const numFmts = new Map()
  const numFmtsEl = firstChild(root, 'numFmts')
  if (numFmtsEl) {
    let count = 0
    for (const item of numFmtsEl.children) {
      if (item.localName !== 'numFmt') continue
      if (++count > 5000) break
      const id = parseNonNegativeInt(item.getAttribute('numFmtId'))
      const code = item.getAttribute('formatCode')
      if (id !== null && typeof code === 'string') numFmts.set(id, code)
    }
  }
  const xfsEl = firstChild(root, 'cellXfs')
  if (xfsEl) {
    let count = 0
    for (const xf of xfsEl.children) {
      if (xf.localName !== 'xf') continue
      if (++count > MAX_STYLES) break
      const numFmtId = parseNonNegativeInt(xf.getAttribute('numFmtId')) ?? 0
      const custom = numFmts.get(numFmtId)
      const builtinCode = DATE_BUILTIN_IDS.has(numFmtId) ? (BUILTIN_FORMATS[numFmtId] || 'yyyy-mm-dd') : (BUILTIN_FORMATS[numFmtId] || 'General')
      const code = custom !== undefined ? custom : builtinCode
      const isDate = DATE_BUILTIN_IDS.has(numFmtId) || isDateFormatCode(code)
      styles.xfs.push({ numFmtId, code, isDate })
    }
  }
  return styles
}
function splitFormatSections(code) {
  const sections = []
  let current = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    if (ch === '"') {
      current += ch; i++
      while (i < code.length) {
        current += code[i]
        if (code[i] === '"') {
          if (code[i + 1] === '"') { current += code[i + 1]; i += 2; continue }
          i++; break
        }
        i++
      }
      continue
    }
    if (ch === '\\') {
      current += ch
      if (i + 1 < code.length) { current += code[i + 1]; i += 2 } else i++
      continue
    }
    if (ch === '[') {
      const end = code.indexOf(']', i + 1)
      if (end < 0) { current += code.slice(i); break }
      current += code.slice(i, end + 1); i = end + 1; continue
    }
    if (ch === ';') { sections.push(current); current = ''; i++; continue }
    current += ch; i++
  }
  sections.push(current)
  return sections
}
function parseNumberSection(section) {
  const items = []
  let i = 0
  let percent = 0
  let fraction = false
  const pushLit = text => { if (text) items.push({ type: 'lit', text }) }
  while (i < section.length) {
    const ch = section[i]
    if (ch === '"') {
      let text = ''; i++
      while (i < section.length) {
        if (section[i] === '"') {
          if (section[i + 1] === '"') { text += '"'; i += 2; continue }
          i++; break
        }
        text += section[i++]
      }
      pushLit(text); continue
    }
    if (ch === '\\') { if (i + 1 < section.length) pushLit(section[i + 1]); i += 2; continue }
    if (ch === '_' || ch === '*') { i += 2; continue }
    if (ch === '[') {
      const end = section.indexOf(']', i + 1)
      if (end < 0) break
      const inside = section.slice(i + 1, end)
      if (inside.startsWith('$') && inside.length > 1 && inside[1] !== '-') pushLit(inside[1])
      i = end + 1; continue
    }
    if (ch === '/') { fraction = true; pushLit('/'); i++; continue }
    if (ch === '%') { percent++; pushLit('%'); i++; continue }
    if ('0#?.,'.includes(ch)) { items.push({ type: 'num', text: ch }); i++; continue }
    if (ch === 'E' || ch === 'e') {
      const match = /^[Ee][+-][0#?]+/.exec(section.slice(i))
      if (match) { items.push({ type: 'num', text: match[0] }); i += match[0].length; continue }
    }
    pushLit(ch); i++
  }
  const firstNum = items.findIndex(item => item.type === 'num')
  if (firstNum < 0) return { hasDigits: false, percent, fraction }
  let lastNum = firstNum
  for (let j = items.length - 1; j >= 0; j--) {
    if (items[j].type === 'num') { lastNum = j; break }
  }
  const prefix = items.slice(0, firstNum).map(item => item.text).join('')
  const suffix = items.slice(lastNum + 1).map(item => item.text).join('')
  const numText = items.slice(firstNum, lastNum + 1).filter(item => item.type === 'num').map(item => item.text).join('')
  return { hasDigits: true, numText, prefix, suffix, percent, fraction }
}
const numberFormatCache = new Map()
function getNumberFormat(grouping, min, max) {
  const key = (grouping ? '1' : '0') + '|' + min + '|' + max
  let formatter = numberFormatCache.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-US', {
      useGrouping: grouping,
      minimumFractionDigits: min,
      maximumFractionDigits: max,
    })
    numberFormatCache.set(key, formatter)
  }
  return formatter
}
function formatNumber(raw, value, code) {
  const trimmedRaw = raw.trim()
  if (!code) return trimmedRaw
  const trimmedCode = code.trim()
  if (!trimmedCode || /^general$/i.test(trimmedCode) || !/[0#?]/.test(trimmedCode)) return trimmedRaw
  const sections = splitFormatSections(trimmedCode)
  if (!sections.length) return trimmedRaw
  let sectionIndex = 0
  let negativeAuto = false
  let absValue = value
  if (value < 0) {
    absValue = -value
    if (sections.length > 1) sectionIndex = 1
    else negativeAuto = true
  } else if (value === 0 && sections.length > 2) sectionIndex = 2
  const parsed = parseNumberSection(sections[sectionIndex] ?? sections[0] ?? '')
  if (!parsed.hasDigits || parsed.fraction) return trimmedRaw
  const { numText, prefix, suffix, percent } = parsed
  const expIndex = numText.search(/[Ee]/)
  const mantissaPattern = expIndex >= 0 ? numText.slice(0, expIndex) : numText
  const exponentPattern = expIndex >= 0 ? numText.slice(expIndex + 1) : ''
  const dotIndex = mantissaPattern.indexOf('.')
  const integerPattern = dotIndex >= 0 ? mantissaPattern.slice(0, dotIndex) : mantissaPattern
  const fractionPattern = (dotIndex >= 0 ? mantissaPattern.slice(dotIndex + 1) : '').replace(/[^0#?]/g, '')
  const decimals = Math.min(10, fractionPattern.length)
  const minDecimals = Math.min(decimals, (fractionPattern.match(/0/g) || []).length)
  const grouping = integerPattern.includes(',')
  const scaled = absValue * Math.pow(100, percent)
  if (!Number.isFinite(scaled)) return trimmedRaw
  let formattedNumber
  if (exponentPattern) {
    const expDigitsMatch = exponentPattern.match(/[0#?]+/)
    const expDigits = Math.min(10, expDigitsMatch ? expDigitsMatch[0].length : 1)
    const [mantissa, expPart] = scaled.toExponential(decimals).split('e')
    const expValue = Number(expPart)
    const expSign = expValue >= 0 ? '+' : '-'
    const expAbs = Math.abs(expValue).toString().padStart(expDigits, '0')
    formattedNumber = mantissa + 'E' + expSign + expAbs
  } else {
    formattedNumber = getNumberFormat(grouping, minDecimals, decimals).format(scaled)
  }
  return (negativeAuto ? '-' : '') + prefix + formattedNumber + suffix
}
function serialToParts(serial, date1904) {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958466) return null
  let days = Math.floor(serial)
  let msTotal = Math.round((serial - days) * 86400000)
  if (msTotal >= 86400000) { msTotal -= 86400000; days += 1 }
  let y, m, d, weekday
  const fakeLeap = !date1904 && days === 60
  if (fakeLeap) {
    y = 1900; m = 2; d = 29; weekday = 4
  } else {
    let base
    if (date1904) base = Date.UTC(1904, 0, 1)
    else if (days < 60) base = Date.UTC(1899, 11, 31)
    else base = Date.UTC(1899, 11, 30)
    const date = new Date(base + days * 86400000)
    if (Number.isNaN(date.getTime())) return null
    y = date.getUTCFullYear(); m = date.getUTCMonth() + 1; d = date.getUTCDate(); weekday = date.getUTCDay()
  }
  return {
    y, m, d, weekday,
    h: Math.floor(msTotal / 3600000),
    mi: Math.floor((msTotal % 3600000) / 60000),
    s: Math.floor((msTotal % 60000) / 1000),
    ms: msTotal % 1000,
  }
}
function pad2(value) { return String(value).padStart(2, '0') }
function tokenizeDatePattern(pattern) {
  const tokens = []
  let i = 0
  const pushLit = text => {
    if (!text) return
    const last = tokens[tokens.length - 1]
    if (last && last.type === 'lit') last.text += text
    else tokens.push({ type: 'lit', text })
  }
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '"') {
      let text = ''; i++
      while (i < pattern.length) {
        if (pattern[i] === '"') {
          if (pattern[i + 1] === '"') { text += '"'; i += 2; continue }
          i++; break
        }
        text += pattern[i++]
      }
      pushLit(text); continue
    }
    if (ch === '\\') { if (i + 1 < pattern.length) pushLit(pattern[i + 1]); i += 2; continue }
    if (ch === '_' || ch === '*') { i += 2; continue }
    if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end < 0) break
      const inside = pattern.slice(i + 1, end)
      const elapsed = /^(h+|m+|s+)$/i.exec(inside)
      if (elapsed) tokens.push({ type: 'elapsed', unit: inside[0].toLowerCase(), width: inside.length })
      i = end + 1; continue
    }
    const rest = pattern.slice(i)
    const ampm = /^(AM\/PM|A\/P)/i.exec(rest)
    if (ampm) { tokens.push({ type: 'ampm', text: ampm[0] }); i += ampm[0].length; continue }
    if (ch === '.' && pattern[i + 1] === '0') {
      let j = i + 1
      while (j < pattern.length && pattern[j] === '0') j++
      let prev = null
      for (let k = tokens.length - 1; k >= 0; k--) {
        if (tokens[k].type !== 'lit') { prev = tokens[k]; break }
      }
      if (prev && prev.type === 'word' && /^s+$/i.test(prev.text)) {
        tokens.push({ type: 'fracsec', digits: j - i - 1 })
        i = j; continue
      }
    }
    if (/[a-zA-Z]/.test(ch)) {
      const lower = ch.toLowerCase()
      let j = i + 1
      while (j < pattern.length && pattern[j].toLowerCase() === lower) j++
      tokens.push({ type: 'word', text: pattern.slice(i, j) })
      i = j; continue
    }
    pushLit(ch); i++
  }
  return tokens
}
function neighborMeaningful(tokens, index, step) {
  for (let i = index + step; i >= 0 && i < tokens.length; i += step) {
    const token = tokens[i]
    if (token.type === 'lit') continue
    if (token.type === 'word' && token.kind === 'literal') continue
    return token
  }
  return null
}
function defaultDateFormat(parts) {
  const date = String(parts.y).padStart(4, '0') + '-' + pad2(parts.m) + '-' + pad2(parts.d)
  if (parts.h || parts.mi || parts.s || parts.ms) return date + ' ' + pad2(parts.h) + ':' + pad2(parts.mi) + ':' + pad2(parts.s)
  return date
}
function formatExcelDate(serial, code, date1904) {
  const parts = serialToParts(serial, date1904)
  if (!parts) return null
  let pattern = typeof code === 'string' && code ? code : ''
  if (pattern.includes(';')) pattern = splitFormatSections(pattern)[0] || ''
  if (!pattern || /^general$/i.test(pattern.trim())) pattern = ''
  const tokens = pattern ? tokenizeDatePattern(pattern) : []
  if (!tokens.length) return defaultDateFormat(parts)
  const resolved = tokens.map(token => {
    if (token.type !== 'word') return token
    const lower = token.text.toLowerCase()
    if (/^y+$/.test(lower)) return { ...token, kind: 'year' }
    if (/^m+$/.test(lower)) return { ...token, kind: 'month' }
    if (/^d+$/.test(lower)) return { ...token, kind: 'day' }
    if (/^h+$/.test(lower)) return { ...token, kind: 'hour' }
    if (/^s+$/.test(lower)) return { ...token, kind: 'second' }
    return { ...token, kind: 'literal' }
  })
  for (let i = 0; i < resolved.length; i++) {
    const token = resolved[i]
    if (token.type !== 'word' || token.kind !== 'month') continue
    const prev = neighborMeaningful(resolved, i, -1)
    const next = neighborMeaningful(resolved, i, 1)
    const prevHour = prev && (prev.type === 'elapsed' ? prev.unit === 'h' : prev.kind === 'hour')
    const nextSecond = next && (next.type === 'elapsed' ? next.unit === 's' : next.kind === 'second')
    if (prevHour || nextSecond) token.kind = 'minute'
  }
  if (!resolved.some(token => token.type !== 'lit' && token.kind !== 'literal')) return defaultDateFormat(parts)
  const hasAmPm = resolved.some(token => token.type === 'ampm')
  let out = ''
  for (const token of resolved) {
    if (token.type === 'lit') { out += token.text; continue }
    if (token.type === 'ampm') {
      const long = token.text.includes('/')
      const base = long ? (parts.h >= 12 ? 'PM' : 'AM') : (parts.h >= 12 ? 'P' : 'A')
      const upper = token.text === token.text.toUpperCase() && token.text !== token.text.toLowerCase()
      out += upper ? base : base.toLowerCase()
      continue
    }
    if (token.type === 'elapsed') {
      const total = token.unit === 'h'
        ? Math.floor(serial * 24 + 1e-7)
        : token.unit === 'm'
          ? Math.floor(serial * 1440 + 1e-7)
          : Math.floor(serial * 86400 + 1e-7)
      const text = String(Math.max(0, total))
      out += token.width > 1 ? text.padStart(token.width, '0') : text
      continue
    }
    if (token.type === 'fracsec') {
      const ms = String(parts.ms).padStart(3, '0')
      out += token.digits <= 3 ? ms.slice(0, token.digits) : ms + '0'.repeat(token.digits - 3)
      continue
    }
    if (token.type === 'word') {
      if (token.kind === 'year') {
        if (token.text.length >= 4) out += String(parts.y).padStart(4, '0')
        else if (token.text.length === 2) out += String(parts.y % 100).padStart(2, '0')
        else out += String(parts.y)
      } else if (token.kind === 'month') {
        const len = token.text.length
        out += len >= 4 ? MONTHS_LONG[parts.m - 1] : len === 3 ? MONTHS_SHORT[parts.m - 1] : len === 2 ? pad2(parts.m) : String(parts.m)
      } else if (token.kind === 'minute') {
        out += token.text.length >= 2 ? pad2(parts.mi) : String(parts.mi)
      } else if (token.kind === 'day') {
        const len = token.text.length
        if (len >= 4) out += WEEKDAYS_LONG[parts.weekday]
        else if (len === 3) out += WEEKDAYS_SHORT[parts.weekday]
        else out += len === 2 ? pad2(parts.d) : String(parts.d)
      } else if (token.kind === 'hour') {
        const hour = hasAmPm ? (parts.h % 12 || 12) : parts.h
        out += token.text.length >= 2 ? pad2(hour) : String(hour)
      } else if (token.kind === 'second') {
        out += token.text.length >= 2 ? pad2(parts.s) : String(parts.s)
      } else out += token.text || ''
    }
  }
  return out
}
function formatIsoCellDate(raw) {
  const text = (raw || '').trim()
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?/.exec(text)
  if (!match) return text
  return match[2] ? match[1] + ' ' + match[2] : match[1]
}
function buildCell(cEl, row, col, shared, styles, date1904) {
  const cellType = cEl.getAttribute('t') || 'n'
  const styleIndex = parseNonNegativeInt(cEl.getAttribute('s'))
  const style = styleIndex !== null && styleIndex < styles.xfs.length ? styles.xfs[styleIndex] : null
  const vEl = firstChild(cEl, 'v')
  const isEl = firstChild(cEl, 'is')
  const rawV = vEl ? vEl.textContent : ''
  const formula = !!firstChild(cEl, 'f')
  let display = ''
  let kind = 'empty'
  let truncated = false
  if (cellType === 's') {
    const index = parseNonNegativeInt(rawV.trim())
    if (index !== null && index < shared.length) {
      display = shared[index].text; truncated = shared[index].truncated; kind = display ? 'text' : 'empty'
    } else if (rawV.trim() !== '') {
      display = '#REF!'; kind = 'error'
    }
  } else if (cellType === 'inlineStr') {
    if (isEl) {
      const rich = parseRichText(isEl)
      display = rich.text; truncated = rich.truncated; kind = display ? 'text' : 'empty'
    }
  } else if (cellType === 'str') {
    const text = clampText(rawV)
    display = text.text; truncated = text.truncated; kind = display ? 'text' : 'empty'
  } else if (cellType === 'b') {
    display = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : clampText(rawV).text
    kind = display ? 'bool' : 'empty'
  } else if (cellType === 'e') {
    const text = clampText(rawV)
    display = text.text || '#ERROR!'; truncated = text.truncated; kind = 'error'
  } else if (cellType === 'd') {
    const text = clampText(formatIsoCellDate(rawV))
    display = text.text; truncated = text.truncated; kind = display ? 'date' : 'empty'
  } else if (rawV !== '') {
    const trimmed = rawV.trim()
    const number = Number(trimmed)
    if (trimmed !== '' && Number.isFinite(number)) {
      if (style && style.isDate) {
        const formatted = formatExcelDate(number, style.code, date1904)
        if (formatted !== null) {
          const text = clampText(formatted)
          display = text.text; truncated = text.truncated; kind = 'date'
        } else {
          const text = clampText(trimmed)
          display = text.text; truncated = text.truncated; kind = 'number'
        }
      } else {
        const formatted = formatNumber(rawV, number, style && style.code)
        const text = clampText(formatted)
        display = text.text; truncated = text.truncated; kind = 'number'
      }
    } else {
      const text = clampText(rawV)
      display = text.text; truncated = text.truncated; kind = display ? 'text' : 'empty'
    }
  }
  if (!display) kind = 'empty'
  return { row, col, display, kind, formula, truncated }
}
function parseSheet(pkg, path, shared, styles, date1904) {
  if (!path) fail('该工作表文件缺失，无法读取。')
  const doc = pkg.xml(path)
  if (!doc || !doc.documentElement) fail('工作表文件缺失，无法读取。')
  const root = doc.documentElement
  if (root.localName !== 'worksheet') fail('工作表结构无效，无法读取。')
  const rows = new Map()
  let invalidRefs = 0
  const sheetData = firstChild(root, 'sheetData')
  if (sheetData) {
    let cellCount = 0
    let prevRow = 0
    for (const rowEl of sheetData.children) {
      if (rowEl.localName !== 'row') continue
      const rowAttr = rowEl.getAttribute('r')
      let rowIndex = null
      if (rowAttr === null) {
        rowIndex = prevRow + 1
        if (rowIndex > MAX_ROWS) rowIndex = null
      } else {
        const parsedRow = parsePositiveInt(rowAttr)
        if (parsedRow !== null && parsedRow <= MAX_ROWS) rowIndex = parsedRow
        else invalidRefs++
      }
      if (rowIndex !== null) prevRow = rowIndex
      let prevCol = 0
      for (const cEl of rowEl.children) {
        if (cEl.localName !== 'c') continue
        if (++cellCount > MAX_CELLS) fail('工作表内容过多，无法完整预览，请拆分工作表后再试。')
        if (rowIndex === null) { invalidRefs++; continue }
        const ref = cEl.getAttribute('r')
        let coord = null
        if (ref === null) {
          if (prevCol < MAX_COLS) { prevCol += 1; coord = { row: rowIndex, col: prevCol } }
        } else {
          const parsedRef = parseCellRef(ref)
          if (parsedRef) {
            coord = parsedRef
            prevCol = parsedRef.col
          } else invalidRefs++
        }
        if (!coord) continue
        const cell = buildCell(cEl, coord.row, coord.col, shared, styles, date1904)
        let rowMap = rows.get(coord.row)
        if (!rowMap) { rowMap = new Map(); rows.set(coord.row, rowMap) }
        rowMap.set(coord.col, cell)
      }
    }
  }
  return { rows, sortedRows: [...rows.keys()].sort((a, b) => a - b), invalidRefs }
}
function svgRoot() {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  return svg
}
function pathIcon(d) {
  const svg = svgRoot()
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', d)
  svg.append(path)
  return svg
}
function searchIcon() {
  const svg = svgRoot()
  const circle = document.createElementNS(SVG_NS, 'circle')
  circle.setAttribute('cx', '11'); circle.setAttribute('cy', '11'); circle.setAttribute('r', '7')
  const line = document.createElementNS(SVG_NS, 'path')
  line.setAttribute('d', 'm20 20-3.8-3.8')
  svg.append(circle, line)
  return svg
}
function appendHighlighted(container, text, query) {
  if (!query || !text) { container.textContent = text || ''; return }
  const lower = text.toLowerCase()
  if (lower.length !== text.length) { container.textContent = text; return }
  let start = 0
  while (start < text.length) {
    const index = lower.indexOf(query, start)
    if (index < 0) break
    if (index > start) container.append(document.createTextNode(text.slice(start, index)))
    const mark = document.createElement('mark')
    mark.textContent = text.slice(index, index + query.length)
    container.append(mark)
    start = index + query.length
  }
  if (start < text.length) container.append(document.createTextNode(text.slice(start)))
}
function displayWidthUnits(text) {
  let units = 0
  const limit = Math.min(text.length, 80)
  for (let i = 0; i < limit; i++) units += text.charCodeAt(i) > 0x2e7f ? 2 : 1
  if (text.length > limit) units += 1
  return units
}
function computeBaseCols(sheet) {
  let min = Infinity
  let max = 0
  const occupied = new Set()
  for (const rowMap of sheet.rows.values()) {
    for (const col of rowMap.keys()) {
      if (col < min) min = col
      if (col > max) max = col
      occupied.add(col)
    }
  }
  if (!occupied.size) return []
  if (max - min + 1 <= MAX_VISIBLE_COLS) {
    const cols = []
    for (let col = min; col <= max; col++) cols.push(col)
    return cols
  }
  return [...occupied].sort((a, b) => a - b)
}

export function renderXlsx(pkg, root) {
  root.replaceChildren()
  const workbook = loadWorkbook(pkg)
  const state = {
    sheets: workbook.sheets,
    styles: workbook.styles,
    shared: workbook.shared,
    date1904: workbook.date1904,
    active: 0,
    sheet: null,
    sheetError: null,
    query: '',
    page: 0,
    colPage: 0,
    selected: null,
    view: null,
    grid: [],
  }

  const view = make('section', 'xlsx-view')
  view.setAttribute('aria-label', 'Excel 工作簿预览')
  const tabbar = make('div', 'xlsx-tabs')
  tabbar.setAttribute('role', 'tablist')
  tabbar.setAttribute('aria-label', '工作表')
  const panel = make('div', 'xlsx-panel')
  panel.id = 'xlsx-panel'
  panel.setAttribute('role', 'tabpanel')
  const toolbar = make('div', 'xlsx-toolbar')
  const searchBox = make('div', 'xlsx-searchbox')
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'xlsx-search-input'
  searchInput.placeholder = '搜索当前工作表'
  searchInput.setAttribute('aria-label', '搜索当前工作表')
  searchInput.autocomplete = 'off'
  searchInput.spellcheck = false
  searchInput.maxLength = 120
  const clearBtn = make('button', 'icon-btn xlsx-search-clear')
  clearBtn.type = 'button'
  clearBtn.setAttribute('aria-label', '清除搜索')
  clearBtn.append(pathIcon('M18 6 6 18 M6 6 18 18'))
  clearBtn.hidden = true
  searchBox.append(searchIcon(), searchInput, clearBtn)
  const colNav = make('div', 'xlsx-colnav')
  colNav.hidden = true
  const colPrev = make('button', 'icon-btn')
  colPrev.type = 'button'
  colPrev.setAttribute('aria-label', '上一组列')
  colPrev.append(pathIcon('m15 18-6-6 6-6'))
  const colLabel = make('span', 'xlsx-colnav-label')
  const colNext = make('button', 'icon-btn')
  colNext.type = 'button'
  colNext.setAttribute('aria-label', '下一组列')
  colNext.append(pathIcon('m9 18 6-6-6-6'))
  colNav.append(colPrev, colLabel, colNext)
  toolbar.append(searchBox, colNav)
  const main = make('div', 'xlsx-main')
  const gridWrap = make('div', 'xlsx-grid-wrap')
  gridWrap.setAttribute('role', 'region')
  gridWrap.setAttribute('aria-label', '工作表网格')
  gridWrap.tabIndex = 0
  const inspector = make('aside', 'inset-group xlsx-inspector')
  inspector.setAttribute('aria-label', '单元格详情')
  main.append(gridWrap, inspector)
  const pager = make('div', 'xlsx-pager')
  const pagerStatus = make('span', 'xlsx-pager-status')
  const more = make('span', 'xlsx-more')
  function updateOverflow() {
    const right = gridWrap.scrollLeft + gridWrap.clientWidth < gridWrap.scrollWidth - 1
    const label = right ? '向右滚动查看更多列 →' : gridWrap.scrollLeft > 1 ? '← 左侧还有列' : ''
    if (more.textContent !== label) more.textContent = label
    more.hidden = !label
  }
  gridWrap.addEventListener('scroll', updateOverflow, { passive: true })
  new ResizeObserver(updateOverflow).observe(gridWrap)
  const pagerActions = make('div', 'xlsx-pager-actions')
  const prevBtn = make('button', 'btn subtle', '上一页')
  prevBtn.type = 'button'
  const nextBtn = make('button', 'btn subtle', '下一页')
  nextBtn.type = 'button'
  pagerActions.append(prevBtn, nextBtn)
  pager.append(pagerStatus, more, pagerActions)
  panel.append(toolbar, main, pager)
  view.append(tabbar, panel)
  root.append(view)

  const tabButtons = []
  state.sheets.forEach((sheet, index) => {
    const btn = make('button', 'xlsx-tab', sheet.name)
    btn.type = 'button'
    btn.id = 'xlsx-tab-' + index
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-controls', 'xlsx-panel')
    btn.title = sheet.name
    btn.addEventListener('click', () => { if (index !== state.active) selectSheet(index) })
    tabButtons.push(btn)
    tabbar.append(btn)
  })

  function updateTabs() {
    tabButtons.forEach((btn, index) => {
      const active = index === state.active
      btn.setAttribute('aria-selected', active ? 'true' : 'false')
      btn.tabIndex = active ? 0 : -1
    })
    panel.setAttribute('aria-labelledby', 'xlsx-tab-' + state.active)
  }

  function updateSearchUI() {
    const disabled = !state.sheet
    searchInput.disabled = disabled
    searchBox.classList.toggle('is-disabled', disabled)
    clearBtn.hidden = disabled || state.query.length === 0
  }

  function stateBox(title, text, actionLabel, onAction, error) {
    const box = make('div', 'xlsx-state' + (error ? ' is-error' : ''))
    box.setAttribute('role', error ? 'alert' : 'status')
    const titleNode = make('p', 'xlsx-state-title', title)
    const textNode = make('p', 'xlsx-state-text', text)
    box.append(titleNode, textNode)
    if (actionLabel) {
      const action = make('button', 'btn primary', actionLabel)
      action.type = 'button'
      action.addEventListener('click', onAction)
      box.append(action)
    }
    return box
  }

  function computeColWidths(pageRows, pageCols) {
    return pageCols.map(col => {
      let units = colName(col).length + 1
      for (const row of pageRows) {
        const rowMap = state.sheet.rows.get(row)
        const cell = rowMap ? rowMap.get(col) : null
        if (!cell || !cell.display) continue
        const measured = displayWidthUnits(cell.display)
        if (measured > units) units = measured
      }
      const px = Math.ceil(Math.min(34, units) * 7.4 + 19)
      return Math.max(52, Math.min(260, px))
    })
  }

  function computeRowHeaderWidth(pageRows) {
    let digits = 1
    for (const row of pageRows) digits = Math.max(digits, String(row).length)
    return Math.max(36, Math.min(90, digits * 9 + 20))
  }

  function updateActiveHeaders() {
    for (const node of gridWrap.querySelectorAll('.xlsx-colhead.is-active, .xlsx-rowhead.is-active')) {
      node.classList.remove('is-active')
    }
    if (!state.selected) return
    const colHead = gridWrap.querySelector('.xlsx-colhead[data-col="' + state.selected.col + '"]')
    const rowHead = gridWrap.querySelector('.xlsx-rowhead[data-row="' + state.selected.row + '"]')
    if (colHead) colHead.classList.add('is-active')
    if (rowHead) rowHead.classList.add('is-active')
  }

  function renderInspector() {
    if (!state.sheet || state.sheetError || !state.view ||
        !state.view.rowSource.length || !state.view.pageCols.length) {
      inspector.hidden = true
      return
    }
    inspector.hidden = false
    inspector.replaceChildren()
    if (!state.selected) {
      const head = make('div', 'xlsx-insp-head')
      head.append(make('span', 'xlsx-insp-label', '单元格详情'))
      inspector.append(head, make('p', 'xlsx-hint', '点击查看完整内容，用方向键切换单元格。'))
      return
    }
    const { row, col } = state.selected
    const address = colName(col) + row
    const rowMap = state.sheet.rows.get(row)
    const cell = rowMap ? rowMap.get(col) : null
    const kind = cell ? cell.kind : 'empty'
    const head = make('div', 'xlsx-insp-head')
    head.append(make('span', 'xlsx-insp-label', '单元格'))
    head.append(make('span', 'xlsx-address', address))
    head.append(make('span', 'xlsx-tag', KIND_LABELS[kind] || '文本'))
    if (cell && cell.formula) head.append(make('span', 'xlsx-tag is-formula', '公式缓存'))
    const value = make('div', 'xlsx-value')
    if (cell && cell.display) value.textContent = cell.display
    else {
      value.classList.add('is-empty')
      value.textContent = '（空单元格）'
    }
    inspector.append(head, value)
    if (cell && cell.formula) {
      inspector.append(make('p', 'xlsx-note', cell.display
        ? '此单元格含公式，仅读取文件内保存的缓存结果，不执行公式。'
        : '此单元格含公式，但文件没有保存缓存结果。'))
    }
    if (cell && cell.truncated) {
      inspector.append(make('p', 'xlsx-note', '内容较长，仅显示前 ' + MAX_TEXT + ' 个字符。'))
    }
  }

  function renderPager() {
    const current = state.view
    if (!state.sheet || state.sheetError || !current || !current.rowSource.length || !current.pageCols.length) {
      pager.hidden = true
      prevBtn.disabled = true
      nextBtn.disabled = true
      return
    }
    pager.hidden = false
    prevBtn.disabled = state.page === 0
    nextBtn.disabled = state.page >= current.pageCount - 1
    const first = current.pageRows[0]
    const last = current.pageRows[current.pageRows.length - 1]
    const range = first === last ? '第 ' + first + ' 行' : '第 ' + first + '–' + last + ' 行'
    let status
    if (current.effectiveQuery) {
      status = '匹配 ' + current.rowSource.length + ' 行（' + current.matchCount + ' 个单元格） · ' + range
    } else {
      status = range + ' · 共 ' + current.rowSource.length + ' 行'
    }
    if (current.pageCount > 1) status += ' · 第 ' + (state.page + 1) + '/' + current.pageCount + ' 页'
    pagerStatus.textContent = status
  }

  function updateColNav(colSource, pageCols, colPageCount) {
    if (!pageCols.length || colPageCount <= 1) { colNav.hidden = true; return }
    colNav.hidden = false
    colPrev.disabled = state.colPage === 0
    colNext.disabled = state.colPage >= colPageCount - 1
    colLabel.textContent = '列 ' + colName(pageCols[0]) + '–' + colName(pageCols[pageCols.length - 1]) +
      ' · ' + (state.colPage + 1) + '/' + colPageCount
  }

  function renderContent() {
    more.hidden = true
    updateSearchUI()
    if (!state.sheet || state.sheetError) {
      state.view = null
      state.grid = []
      main.classList.add('is-plain')
      inspector.hidden = true
      gridWrap.classList.add('is-state')
      const message = state.sheetError || '工作表内容无效，无法预览。'
      const hint = state.sheets.length > 1 ? ' 可切换到其他工作表查看。' : ''
      gridWrap.replaceChildren(stateBox('无法读取工作表', message + hint, null, null, true))
      return
    }
    const sheet = state.sheet
    const query = state.query.trim().toLowerCase()
    const effectiveQuery = query.length > 0
    let baseRows = sheet.sortedRows
    if (baseRows.length) {
      const min = baseRows[0]
      const max = baseRows[baseRows.length - 1]
      if (max - min + 1 <= ROW_GAP_LIMIT) {
        const range = []
        for (let row = min; row <= max; row++) range.push(row)
        baseRows = range
      }
    }
    const baseCols = computeBaseCols(sheet)
    let rowSource = baseRows
    let colSource = baseCols
    let matchCount = 0
    if (effectiveQuery) {
      const matchedRows = []
      const matchedCols = new Set()
      for (const row of baseRows) {
        const rowMap = sheet.rows.get(row)
        if (!rowMap) continue
        let hit = false
        for (const [col, cell] of rowMap) {
          if (!cell.display) continue
          if (cell.display.toLowerCase().includes(query)) {
            hit = true
            matchCount++
            matchedCols.add(col)
          }
        }
        if (hit) matchedRows.push(row)
      }
      rowSource = matchedRows
      if (baseCols.length > MAX_VISIBLE_COLS) colSource = [...matchedCols].sort((a, b) => a - b)
    }
    let colPageCount = colSource.length <= MAX_VISIBLE_COLS ? 1 : Math.max(1, Math.ceil(colSource.length / COL_PAGE_SIZE))
    if (state.colPage >= colPageCount) state.colPage = colPageCount - 1
    if (state.colPage < 0) state.colPage = 0
    const pageCols = colPageCount === 1
      ? colSource
      : colSource.slice(state.colPage * COL_PAGE_SIZE, (state.colPage + 1) * COL_PAGE_SIZE)
    const pageCount = Math.max(1, Math.ceil(rowSource.length / PAGE_SIZE))
    if (state.page >= pageCount) state.page = pageCount - 1
    if (state.page < 0) state.page = 0
    const pageRows = rowSource.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE)
    if (state.selected) {
      if (!pageRows.includes(state.selected.row) || !pageCols.includes(state.selected.col)) state.selected = null
    }
    state.view = { rowSource, pageRows, pageCols, pageCount, colPageCount, matchCount, effectiveQuery }
    updateColNav(colSource, pageCols, colPageCount)
    if (!rowSource.length || !pageCols.length) {
      state.grid = []
      main.classList.add('is-plain')
      inspector.hidden = true
      gridWrap.classList.add('is-state')
      if (effectiveQuery) {
        const raw = state.query.trim()
        gridWrap.replaceChildren(stateBox(
          '没有匹配“' + raw + '”的单元格',
          '请尝试更短的关键词，或清除搜索查看全部内容。',
          '清除搜索',
          () => clearSearch(true),
        ))
      } else {
        const invalid = sheet.invalidRefs > 0
        const message = invalid
          ? '工作表包含无效或超出范围的单元格引用，没有可显示的单元格。'
          : (state.sheets.length > 1 ? '此工作表没有可显示的单元格，可切换到其他工作表查看。' : '此工作表没有可显示的单元格。')
        gridWrap.replaceChildren(stateBox('此工作表为空', message))
      }
      return
    }
    main.classList.remove('is-plain')
    inspector.hidden = false
    gridWrap.classList.remove('is-state')
    gridWrap.setAttribute('aria-label', '工作表 ' + sheet.name + ' 网格')
    const widths = computeColWidths(pageRows, pageCols)
    const rowHeaderWidth = computeRowHeaderWidth(pageRows)
    gridWrap.style.scrollPaddingLeft = rowHeaderWidth + 'px'
    const table = make('table', 'xlsx-grid')
    table.append(make('caption', 'xlsx-sr', '工作表 ' + sheet.name))
    const colgroup = document.createElement('colgroup')
    const cornerCol = document.createElement('col')
    cornerCol.style.width = rowHeaderWidth + 'px'
    colgroup.append(cornerCol)
    let totalWidth = rowHeaderWidth
    widths.forEach(width => {
      const col = document.createElement('col')
      col.style.width = width + 'px'
      colgroup.append(col)
      totalWidth += width
    })
    table.style.width = totalWidth + 'px'
    table.append(colgroup)
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    const corner = make('th', 'xlsx-corner')
    corner.scope = 'col'
    corner.append(make('span', 'xlsx-sr', '行号与列标'))
    headRow.append(corner)
    pageCols.forEach(col => {
      const th = make('th', 'xlsx-colhead', colName(col))
      th.scope = 'col'
      th.dataset.col = String(col)
      headRow.append(th)
    })
    thead.append(headRow)
    const tbody = document.createElement('tbody')
    const grid = []
    let firstButton = null
    pageRows.forEach((row, ri) => {
      const tr = document.createElement('tr')
      const rowHead = make('th', 'xlsx-rowhead', String(row))
      rowHead.scope = 'row'
      rowHead.dataset.row = String(row)
      tr.append(rowHead)
      const rowMap = sheet.rows.get(row)
      const buttons = []
      pageCols.forEach((col, ci) => {
        const td = make('td', 'xlsx-cellwrap')
        const cell = rowMap ? rowMap.get(col) : null
        const display = cell ? cell.display : ''
        const kind = cell ? cell.kind : 'empty'
        const address = colName(col) + row
        const btn = make('button', 'xlsx-cell is-' + kind)
        btn.type = 'button'
        btn.dataset.row = String(row)
        btn.dataset.col = String(col)
        btn.dataset.ri = String(ri)
        btn.dataset.ci = String(ci)
        const selected = state.selected && state.selected.row === row && state.selected.col === col
        btn.tabIndex = selected ? 0 : -1
        if (selected) {
          btn.classList.add('is-selected')
          btn.setAttribute('aria-current', 'true')
        }
        btn.setAttribute('aria-label', display ? address + '：' + display : address + '，空单元格')
        const text = make('span', 'xlsx-cell-text')
        appendHighlighted(text, display, effectiveQuery ? query : '')
        btn.append(text)
        td.append(btn)
        tr.append(td)
        buttons.push(btn)
        if (!firstButton) firstButton = btn
      })
      grid.push(buttons)
      tbody.append(tr)
    })
    table.append(thead, tbody)
    state.grid = grid
    if (!state.selected && firstButton) firstButton.tabIndex = 0
    gridWrap.replaceChildren(table)
    updateOverflow()
    gridWrap.scrollTop = 0
    updateActiveHeaders()
  }

  function selectSheet(index) {
    state.active = index
    state.query = ''
    searchInput.value = ''
    state.page = 0
    state.colPage = 0
    state.selected = null
    state.view = null
    state.sheet = null
    state.sheetError = null
    updateTabs()
    updateSearchUI()
    const info = state.sheets[index]
    try {
      state.sheet = parseSheet(pkg, info.path, state.shared, state.styles, state.date1904)
      state.sheet.name = info.name
    } catch (error) {
      state.sheet = null
      state.sheetError = messageOf(error, '工作表内容无效，无法预览。')
    }
    renderContent()
    renderInspector()
    renderPager()
    gridWrap.scrollTop = 0
    gridWrap.scrollLeft = 0
  }

  function clearSearch(focus) {
    state.query = ''
    searchInput.value = ''
    state.page = 0
    state.colPage = 0
    state.selected = null
    updateSearchUI()
    if (state.sheet) {
      renderContent()
      renderInspector()
      renderPager()
      if (gridWrap.classList.contains('is-state')) gridWrap.scrollTop = 0
    }
    if (focus && !searchInput.disabled) searchInput.focus()
  }

  function focusPagerFallback() {
    if (!prevBtn.disabled) prevBtn.focus()
    else if (!nextBtn.disabled) nextBtn.focus()
    else {
      const first = gridWrap.querySelector('.xlsx-cell')
      if (first) first.focus()
      else gridWrap.focus()
    }
  }

  function goPage(delta) {
    if (!state.view) return
    const next = Math.min(state.view.pageCount - 1, Math.max(0, state.page + delta))
    if (next === state.page) return
    const active = document.activeElement
    state.page = next
    state.selected = null
    renderContent()
    renderInspector()
    renderPager()
    if ((active === prevBtn && prevBtn.disabled) || (active === nextBtn && nextBtn.disabled)) focusPagerFallback()
  }

  function moveColPage(delta) {
    if (!state.view) return
    const next = Math.min(state.view.colPageCount - 1, Math.max(0, state.colPage + delta))
    if (next === state.colPage) return
    const active = document.activeElement
    state.colPage = next
    state.selected = null
    renderContent()
    renderInspector()
    renderPager()
    gridWrap.scrollLeft = 0
    if ((active === colPrev && colPrev.disabled) || (active === colNext && colNext.disabled)) {
      if (!colPrev.disabled) colPrev.focus()
      else if (!colNext.disabled) colNext.focus()
    }
  }

  function selectCell(row, col, button) {
    if (!button) return
    const same = state.selected && state.selected.row === row && state.selected.col === col
    if (same && button.classList.contains('is-selected')) return
    state.selected = { row, col }
    const previous = gridWrap.querySelector('button.xlsx-cell.is-selected')
    if (previous && previous !== button) {
      previous.classList.remove('is-selected')
      previous.removeAttribute('aria-current')
      previous.tabIndex = -1
    }
    button.classList.add('is-selected')
    button.setAttribute('aria-current', 'true')
    button.tabIndex = 0
    updateActiveHeaders()
    renderInspector()
  }

  tabbar.addEventListener('keydown', event => {
    let next = null
    const count = state.sheets.length
    if (event.key === 'ArrowRight') next = (state.active + 1) % count
    else if (event.key === 'ArrowLeft') next = (state.active - 1 + count) % count
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = count - 1
    if (next === null) return
    event.preventDefault()
    if (next !== state.active || !state.sheet) selectSheet(next)
    const btn = tabButtons[next]
    btn.focus()
    if (btn.scrollIntoView) btn.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })

  searchInput.addEventListener('input', () => {
    state.query = searchInput.value
    state.page = 0
    state.colPage = 0
    state.selected = null
    updateSearchUI()
    renderContent()
    renderInspector()
    renderPager()
  })
  searchInput.addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.query) {
      event.preventDefault()
      clearSearch(true)
    }
  })
  clearBtn.addEventListener('click', () => clearSearch(true))
  colPrev.addEventListener('click', () => moveColPage(-1))
  colNext.addEventListener('click', () => moveColPage(1))
  prevBtn.addEventListener('click', () => goPage(-1))
  nextBtn.addEventListener('click', () => goPage(1))

  function cellFromEvent(event) {
    const target = event.target
    return target && target.nodeType === 1 && typeof target.closest === 'function'
      ? target.closest('button.xlsx-cell')
      : null
  }

  gridWrap.addEventListener('focusin', event => {
    const btn = cellFromEvent(event)
    if (!btn) return
    if (!btn.classList.contains('is-selected')) {
      selectCell(Number(btn.dataset.row), Number(btn.dataset.col), btn)
    }
  })
  gridWrap.addEventListener('click', event => {
    const btn = cellFromEvent(event)
    if (!btn || !gridWrap.contains(btn)) return
    selectCell(Number(btn.dataset.row), Number(btn.dataset.col), btn)
  })
  gridWrap.addEventListener('keydown', event => {
    const btn = cellFromEvent(event)
    if (!btn || !state.grid.length) return
    if (event.altKey || event.metaKey) return
    const key = event.key
    if (key === 'Tab') return
    if ((key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') && event.ctrlKey) return
    let ri = Number(btn.dataset.ri)
    let ci = Number(btn.dataset.ci)
    if (!Number.isInteger(ri) || !Number.isInteger(ci)) return
    const rowCount = state.grid.length
    const colCount = state.grid[0].length
    let nextRi = ri
    let nextCi = ci
    if (key === 'ArrowRight') nextCi = Math.min(colCount - 1, ci + 1)
    else if (key === 'ArrowLeft') nextCi = Math.max(0, ci - 1)
    else if (key === 'ArrowDown') nextRi = Math.min(rowCount - 1, ri + 1)
    else if (key === 'ArrowUp') nextRi = Math.max(0, ri - 1)
    else if (key === 'Home') {
      nextCi = 0
      if (event.ctrlKey) nextRi = 0
    } else if (key === 'End') {
      nextCi = colCount - 1
      if (event.ctrlKey) nextRi = rowCount - 1
    } else return
    event.preventDefault()
    const next = state.grid[nextRi] && state.grid[nextRi][nextCi]
    if (!next) return
    if (next !== btn) {
      next.focus({ preventScroll: true })
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    selectCell(Number(next.dataset.row), Number(next.dataset.col), next)
  })

  selectSheet(0)
}
