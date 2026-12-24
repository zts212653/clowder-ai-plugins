// Read-only PPTX preview: presentation rels order, slide/layout/master
// inheritance, scaled slide canvas, text, shapes, groups, images and tables.

const EMU_PER_PX = 9525
const PX_PER_PT = 96 / 72
const DEFAULT_SLIDE_CX = 12192000
const DEFAULT_SLIDE_CY = 6858000
const MAX_SLIDES = 500
const MAX_SHAPES_PER_SLIDE = 2000
const MAX_TOTAL_SHAPES = 20000
const MAX_SLIDE_TEXT = 200000
const MAX_TABLE_COLS = 64
const MAX_TABLE_ROWS = 200
const MAX_TABLE_CELLS = 5000
const MAX_RUN_TEXT = 50000
const MAX_OUTLINE_LINES = 80
const REL_NS = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
]
const SVG_NS = 'http://www.w3.org/2000/svg'
const COLOR_NODES = new Set(['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr'])
const DEFAULT_CLRMAP = {
  bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2',
  accent1: 'accent1', accent2: 'accent2', accent3: 'accent3',
  accent4: 'accent4', accent5: 'accent5', accent6: 'accent6',
  hlink: 'hlink', folHlink: 'folHlink',
}
const FALLBACK_PALETTE = {
  dk1: '#000000', lt1: '#ffffff', dk2: '#1f1f1f', lt2: '#e7e6e6',
  accent1: '#4472c4', accent2: '#ed7d31', accent3: '#a5a5a5',
  accent4: '#ffc000', accent5: '#5b9bd5', accent6: '#70ad47',
  hlink: '#0563c1', folHlink: '#954f72',
}
const PRESET_COLORS = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000',
  blue: '#0000ff', yellow: '#ffff00', cyan: '#00ffff', magenta: '#ff00ff',
  gray: '#808080', grey: '#808080', darkGray: '#a9a9a9', lightGray: '#d3d3d3',
  orange: '#ffa500', purple: '#800080', navy: '#000080', teal: '#008080',
  maroon: '#800000', olive: '#808000', lime: '#00ff00', silver: '#c0c0c0',
}
const DOC_FALLBACK_BG = '#ffffff'
const DOC_FALLBACK_INK = '#000000'
const DOC_FALLBACK_TABLE_LINE = 'rgba(0, 0, 0, 0.18)'
const DOC_MISSING_BG = 'rgba(0, 0, 0, 0.05)'
const DOC_MISSING_BORDER = '1px dashed rgba(0, 0, 0, 0.22)'

function fail(message) { throw new Error(message) }
function clamp(value, min, max) { return Math.min(max, Math.max(min, value)) }
function make(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}
function messageOf(error, fallback) {
  const message = error && typeof error.message === 'string' ? error.message : ''
  return /[\u4e00-\u9fff]/.test(message) ? message : fallback
}
function childNamed(el, name) {
  if (!el) return null
  for (const child of el.children) if (child.localName === name) return child
  return null
}
function parseIntStrict(raw) {
  if (typeof raw !== 'string' || !/^-?\d{1,12}$/.test(raw.trim())) return null
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) ? value : null
}
function parseEmu(raw) {
  const value = parseIntStrict(raw)
  return value !== null && Math.abs(value) <= 1e12 ? value : null
}
function parseEmuOr(raw, fallback) {
  const value = parseEmu(raw)
  return value === null ? fallback : value
}
function intAttr(el, name, fallback, min = -Infinity, max = Infinity) {
  if (!el) return fallback
  const raw = el.getAttribute(name)
  if (raw === null || !/^-?\d+$/.test(raw.trim())) return fallback
  return clamp(Number.parseInt(raw, 10), min, max)
}
function boolToken(raw, fallback = false) {
  if (raw === null || raw === undefined) return fallback
  return !/^(0|false|off|no)$/i.test(String(raw).trim())
}
function boolAttr(el, name, fallback = false) {
  if (!el) return fallback
  return boolToken(el.getAttribute(name), fallback)
}
function parseAngle(raw) {
  if (raw === null || raw === undefined) return 0
  const trimmed = String(raw).trim()
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return 0
  const degrees = Number(trimmed) / 60000
  return Number.isFinite(degrees) && Math.abs(degrees) <= 3600 ? degrees : 0
}
function relationshipAttr(el, attrName) {
  if (!el) return null
  for (const ns of REL_NS) {
    const value = el.getAttributeNS(ns, attrName)
    if (value) return value
  }
  const attrs = el.attributes
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]
    if (attr.localName === attrName && /relationships/i.test(attr.namespaceURI || '')) return attr.value
  }
  return el.getAttribute('r:' + attrName) || null
}
function relsPath(part) {
  const slash = part.lastIndexOf('/')
  return (slash < 0 ? '' : part.slice(0, slash + 1)) + '_rels/' + part.slice(slash + 1) + '.rels'
}
function safeXml(pkg, path) {
  try { return pkg.xml(path) } catch { return null }
}
function safeRelated(pkg, part, id) {
  if (!id) return null
  try { return pkg.related(part, id) } catch { return null }
}
function safeImage(pkg, part, id) {
  const path = safeRelated(pkg, part, id)
  if (!path) return null
  let url = null
  try { url = pkg.image(path) } catch { url = null }
  if (typeof url !== 'string') return null
  return /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(url) ? url : null
}
function readRels(pkg, part) {
  const rels = new Map()
  const doc = safeXml(pkg, relsPath(part))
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
      const path = safeRelated(pkg, part, id)
      if (path) return path
    }
  }
  return null
}

// ---------- colors ----------

function normalizeHex(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/^#/, '')
  if (/^[0-9a-f]{6}$/i.test(raw)) return '#' + raw.toLowerCase()
  if (/^[0-9a-f]{3}$/i.test(raw)) return '#' + raw.split('').map(c => c + c).join('').toLowerCase()
  return null
}
function rgba(hex, alpha = 1) {
  const clean = normalizeHex(hex) || '#000000'
  return {
    r: parseInt(clean.slice(1, 3), 16),
    g: parseInt(clean.slice(3, 5), 16),
    b: parseInt(clean.slice(5, 7), 16),
    a: alpha,
  }
}
function cssColor(color) {
  if (!color) return DOC_FALLBACK_INK
  const r = clamp(Math.round(color.r), 0, 255)
  const g = clamp(Math.round(color.g), 0, 255)
  const b = clamp(Math.round(color.b), 0, 255)
  const a = clamp(Number(color.a), 0, 1)
  if (a >= 0.999) {
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')
  }
  return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + a.toFixed(3) + ')'
}
function rgbToHsl(color) {
  const r = color.r / 255, g = color.g / 255, b = color.b / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  let h = 0, s = 0
  const l = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h /= 6
  }
  return { h, s, l }
}
function hueToRgb(p, q, t) {
  let value = t
  if (value < 0) value += 1
  if (value > 1) value -= 1
  if (value < 1 / 6) return p + (q - p) * 6 * value
  if (value < 1 / 2) return q
  if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6
  return p
}
function hslToRgb(hsl) {
  const { h, s, l } = hsl
  if (s === 0) return { r: l * 255, g: l * 255, b: l * 255 }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return {
    r: hueToRgb(p, q, h + 1 / 3) * 255,
    g: hueToRgb(p, q, h) * 255,
    b: hueToRgb(p, q, h - 1 / 3) * 255,
  }
}
function applyColorMod(color, node) {
  const raw = node.getAttribute('val')
  if (raw === null || !/^-?\d+$/.test(raw.trim())) return
  const value = Number.parseInt(raw, 10)
  const factor = clamp(value / 100000, 0, 1)
  switch (node.localName) {
    case 'alpha':
      color.a = clamp(color.a * factor, 0, 1)
      break
    case 'lumMod': {
      const hsl = rgbToHsl(color)
      hsl.l = clamp(hsl.l * factor, 0, 1)
      Object.assign(color, hslToRgb(hsl))
      break
    }
    case 'lumOff': {
      const hsl = rgbToHsl(color)
      hsl.l = clamp(hsl.l + value / 100000, 0, 1)
      Object.assign(color, hslToRgb(hsl))
      break
    }
    case 'satMod': {
      const hsl = rgbToHsl(color)
      hsl.s = clamp(hsl.s * factor, 0, 1)
      Object.assign(color, hslToRgb(hsl))
      break
    }
    case 'tint':
      color.r = color.r + (255 - color.r) * (1 - factor)
      color.g = color.g + (255 - color.g) * (1 - factor)
      color.b = color.b + (255 - color.b) * (1 - factor)
      break
    case 'shade':
      color.r *= factor
      color.g *= factor
      color.b *= factor
      break
    default:
      break
  }
}
function baseColorOf(node, ctx) {
  const tag = node.localName
  if (tag === 'srgbClr') {
    const hex = normalizeHex(node.getAttribute('val'))
    return hex ? rgba(hex) : null
  }
  if (tag === 'sysClr') {
    const hex = normalizeHex(node.getAttribute('lastClr'))
    return rgba(hex || '#000000')
  }
  if (tag === 'prstClr') {
    const hex = PRESET_COLORS[node.getAttribute('val') || '']
    return hex ? rgba(hex) : null
  }
  if (tag === 'scrgbClr') {
    const r = clamp(intAttr(node, 'r', 0, 0, 100000), 0, 100000) / 100000 * 255
    const g = clamp(intAttr(node, 'g', 0, 0, 100000), 0, 100000) / 100000 * 255
    const b = clamp(intAttr(node, 'b', 0, 0, 100000), 0, 100000) / 100000 * 255
    return { r, g, b, a: 1 }
  }
  if (tag === 'schemeClr') {
    const value = node.getAttribute('val') || ''
    const found = ctx && ctx.scheme ? ctx.scheme.get(value) : null
    return found ? { ...found } : null
  }
  return null
}
function parseColorNode(node, ctx) {
  if (!node || !COLOR_NODES.has(node.localName)) return null
  const color = baseColorOf(node, ctx)
  if (!color) return null
  for (const mod of node.children) applyColorMod(color, mod)
  return color
}
function parseSolidFill(solidEl, ctx) {
  if (!solidEl) return null
  for (const child of solidEl.children) {
    if (!COLOR_NODES.has(child.localName)) continue
    const color = parseColorNode(child, ctx)
    if (color) return color
  }
  return null
}
function parseColorChild(container, ctx) {
  if (!container) return null
  for (const child of container.children) {
    if (!COLOR_NODES.has(child.localName)) continue
    const color = parseColorNode(child, ctx)
    if (color) return color
  }
  return null
}
function parseGradientFill(gradEl, ctx) {
  const gsLst = childNamed(gradEl, 'gsLst')
  if (!gsLst) return null
  const stops = []
  for (const gs of gsLst.children) {
    if (gs.localName !== 'gs' || stops.length >= 12) continue
    const pos = intAttr(gs, 'pos', 0, 0, 100000) / 1000
    const color = parseColorChild(gs, ctx)
    if (color) stops.push({ pos, css: cssColor(color), raw: color })
  }
  if (!stops.length) return null
  if (stops.length === 1) return { type: 'solid', color: stops[0].css }
  const lin = childNamed(gradEl, 'lin')
  const angle = lin ? (parseAngle(lin.getAttribute('ang')) + 90 + 360) % 360 : 180
  return {
    type: 'gradient',
    css: 'linear-gradient(' + angle.toFixed(2) + 'deg, ' +
      stops.map(stop => stop.css + ' ' + stop.pos.toFixed(2) + '%').join(', ') + ')',
  }
}
function parseBlipFill(blipFill, ctx) {
  const blip = childNamed(blipFill, 'blip')
  if (!blip) return null
  const url = ctx.resolveImage(relationshipAttr(blip, 'embed'))
  return url ? { type: 'image', url } : null
}
function parseFillContainer(parent, ctx) {
  if (!parent) return null
  for (const child of parent.children) {
    if (child.localName === 'noFill') return { type: 'none' }
    if (child.localName === 'solidFill') {
      const color = parseSolidFill(child, ctx)
      return color ? { type: 'solid', color: cssColor(color) } : null
    }
    if (child.localName === 'gradFill') return parseGradientFill(child, ctx)
    if (child.localName === 'blipFill') return parseBlipFill(child, ctx)
  }
  return null
}
function applyFillStyle(el, fill) {
  if (!fill || fill.type === 'none') return
  if (fill.type === 'solid') {
    el.style.backgroundColor = fill.color
  } else if (fill.type === 'gradient') {
    el.style.backgroundImage = fill.css
  } else if (fill.type === 'image') {
    el.style.backgroundImage = 'url("' + fill.url + '")'
    el.style.backgroundSize = '100% 100%'
    el.style.backgroundRepeat = 'no-repeat'
  }
}
function fillToBg(fill) {
  if (!fill || fill.type === 'none') return null
  if (fill.type === 'solid') return { color: fill.color, image: null }
  if (fill.type === 'gradient') return { color: DOC_FALLBACK_BG, image: fill.css }
  if (fill.type === 'image') return { color: DOC_FALLBACK_BG, image: 'url("' + fill.url + '")', imageSize: '100% 100%' }
  return null
}
function parseLine(spPr, ctx) {
  const ln = childNamed(spPr, 'ln')
  if (!ln) return null
  const widthEmu = parseEmu(ln.getAttribute('w'))
  const width = widthEmu !== null && widthEmu > 0 ? Math.max(0.75, widthEmu / EMU_PER_PX) : 1
  const fill = parseFillContainer(ln, ctx)
  if (!fill || fill.type !== 'solid') return null
  const dashEl = childNamed(ln, 'prstDash')
  let style = 'solid'
  const dash = dashEl ? dashEl.getAttribute('val') || '' : ''
  if (/^(dash|sysDash|lgDash)$/.test(dash)) style = 'dashed'
  else if (/^(dot|sysDot)$/.test(dash)) style = 'dotted'
  return { width, color: fill.color, style }
}
function parseBorder(tcPr, name, ctx) {
  const ln = childNamed(tcPr, name)
  if (!ln) return null
  const fill = parseFillContainer(ln, ctx)
  if (!fill || fill.type !== 'solid') return { none: true }
  const widthEmu = parseEmu(ln.getAttribute('w'))
  const width = widthEmu !== null && widthEmu > 0 ? Math.max(0.75, widthEmu / EMU_PER_PX) : 1
  const dashEl = childNamed(ln, 'prstDash')
  const dash = dashEl ? dashEl.getAttribute('val') || '' : ''
  const style = /^(dash|sysDash|lgDash)$/.test(dash) ? 'dashed' : /^(dot|sysDot)$/.test(dash) ? 'dotted' : 'solid'
  return { width, color: fill.color, style }
}
function borderCss(border) {
  if (border && border.none) return 'none'
  if (!border) return '1px solid ' + DOC_FALLBACK_TABLE_LINE
  return border.width + 'px ' + border.style + ' ' + border.color
}

// ---------- theme & layout inheritance ----------

function sanitizeTypeface(raw) {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u0000-\u001f"'\\;{},]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
}
function resolveTypeface(raw, ctx) {
  if (typeof raw !== 'string') return ''
  const name = raw.trim()
  if (!name) return ''
  const fonts = ctx.themeFonts || {}
  if (name === '+mj-lt') return fonts.majorLatin || ''
  if (name === '+mn-lt') return fonts.minorLatin || ''
  if (name === '+mj-ea') return fonts.majorEa || ''
  if (name === '+mn-ea') return fonts.minorEa || ''
  if (name === '+mj-cs') return fonts.majorLatin || ''
  if (name === '+mn-cs') return fonts.minorLatin || ''
  if (name.startsWith('+')) return ''
  return sanitizeTypeface(name)
}
function parseTheme(themeDoc) {
  const palette = new Map()
  const fonts = { majorLatin: '', minorLatin: '', majorEa: '', minorEa: '' }
  const root = themeDoc && themeDoc.documentElement
  if (!root || root.localName !== 'theme') return { palette, fonts }
  const elements = childNamed(root, 'themeElements')
  if (!elements) return { palette, fonts }
  const clrScheme = childNamed(elements, 'clrScheme')
  if (clrScheme) {
    for (const item of clrScheme.children) {
      let color = null
      for (const child of item.children) {
        if (!COLOR_NODES.has(child.localName)) continue
        color = parseColorNode(child, { scheme: null })
        if (color) break
      }
      if (color) palette.set(item.localName, color)
    }
  }
  const fontScheme = childNamed(elements, 'fontScheme')
  if (fontScheme) {
    const readFont = (tag, key) => {
      const node = childNamed(fontScheme, tag)
      if (!node) return
      fonts[key + 'Latin'] = sanitizeTypeface(childNamed(node, 'latin')?.getAttribute('typeface'))
      fonts[key + 'Ea'] = sanitizeTypeface(childNamed(node, 'ea')?.getAttribute('typeface'))
      if (!fonts[key + 'Ea']) fonts[key + 'Ea'] = sanitizeTypeface(childNamed(node, 'cs')?.getAttribute('typeface'))
    }
    readFont('majorFont', 'major')
    readFont('minorFont', 'minor')
  }
  return { palette, fonts }
}
function readClrMap(el) {
  if (!el) return null
  let found = false
  const map = { ...DEFAULT_CLRMAP }
  for (const key of Object.keys(DEFAULT_CLRMAP)) {
    const raw = el.getAttribute(key)
    if (raw && /^[A-Za-z0-9]+$/.test(raw)) { map[key] = raw; found = true }
  }
  return found ? map : null
}
function buildScheme(palette, clrMap) {
  const map = new Map()
  const lookup = key => {
    const fromTheme = palette.get(key)
    if (fromTheme) return { ...fromTheme }
    return rgba(FALLBACK_PALETTE[key] || DOC_FALLBACK_INK)
  }
  for (const [target, source] of Object.entries(clrMap)) map.set(target, lookup(source))
  for (const key of Object.keys(FALLBACK_PALETTE)) if (!map.has(key)) map.set(key, lookup(key))
  return map
}
function getBgNode(doc) {
  const root = doc && doc.documentElement
  if (!root) return null
  const cSld = childNamed(root, 'cSld')
  return cSld ? childNamed(cSld, 'bg') : null
}
function parseBg(bgNode, ctx) {
  if (!bgNode) return null
  const bgPr = childNamed(bgNode, 'bgPr')
  if (bgPr) {
    const fill = parseFillContainer(bgPr, ctx)
    const bg = fillToBg(fill)
    if (bg) return bg
  }
  const bgRef = childNamed(bgNode, 'bgRef')
  if (bgRef) {
    const color = parseColorChild(bgRef, ctx)
    if (color) return { color: cssColor(color), image: null }
  }
  return null
}
function parseRawBox(xfrmEl, allowZero = false) {
  if (!xfrmEl) return null
  const off = childNamed(xfrmEl, 'off')
  const ext = childNamed(xfrmEl, 'ext')
  const x = parseEmu(off?.getAttribute('x'))
  const y = parseEmu(off?.getAttribute('y'))
  const cx = parseEmu(ext?.getAttribute('cx'))
  const cy = parseEmu(ext?.getAttribute('cy'))
  if (x === null || y === null || cx === null || cy === null || cx < 0 || cy < 0) return null
  if (!allowZero && (cx <= 0 || cy <= 0)) return null
  return { x, y, cx, cy }
}
function parseXfrmMeta(xfrmEl) {
  if (!xfrmEl) return { rot: 0, flipH: false, flipV: false }
  return {
    rot: parseAngle(xfrmEl.getAttribute('rot')),
    flipH: boolAttr(xfrmEl, 'flipH'),
    flipV: boolAttr(xfrmEl, 'flipV'),
  }
}
function collectPlaceholders(doc) {
  const list = []
  const root = doc && doc.documentElement
  const cSld = root && childNamed(root, 'cSld')
  const spTree = cSld && childNamed(cSld, 'spTree')
  if (!spTree) return list
  for (const el of spTree.children) {
    if (el.localName !== 'sp') continue
    const nvSpPr = childNamed(el, 'nvSpPr')
    const nvPr = nvSpPr && childNamed(nvSpPr, 'nvPr')
    const ph = nvPr && childNamed(nvPr, 'ph')
    if (!ph) continue
    const spPr = childNamed(el, 'spPr')
    const xfrm = spPr && childNamed(spPr, 'xfrm')
    const txBody = childNamed(el, 'txBody')
    list.push({
      type: ph.getAttribute('type') || 'obj',
      idx: ph.getAttribute('idx'),
      geom: parseRawBox(xfrm),
      lstStyle: txBody ? childNamed(txBody, 'lstStyle') : null,
    })
  }
  return list
}
function inheritanceFor(pkg, slidePath, slideRels, cache) {
  const layoutPath = findRelPath(pkg, slidePath, slideRels, 'slideLayout')
  const key = layoutPath || '__none__'
  if (cache.has(key)) return cache.get(key)
  const layoutDoc = layoutPath ? safeXml(pkg, layoutPath) : null
  const layoutValid = layoutDoc && layoutDoc.documentElement?.localName === 'sldLayout' ? layoutDoc : null
  const layoutRels = layoutValid ? readRels(pkg, layoutPath) : new Map()
  const masterPath = layoutValid ? findRelPath(pkg, layoutPath, layoutRels, 'slideMaster') : null
  const masterDocRaw = masterPath ? safeXml(pkg, masterPath) : null
  const masterDoc = masterDocRaw && masterDocRaw.documentElement?.localName === 'sldMaster' ? masterDocRaw : null
  const masterRels = masterDoc ? readRels(pkg, masterPath) : new Map()
  const themePath = masterDoc ? findRelPath(pkg, masterPath, masterRels, 'theme') : null
  const theme = parseTheme(themePath ? safeXml(pkg, themePath) : null)
  const info = {
    layoutPath: layoutValid ? layoutPath : null,
    layoutDoc: layoutValid,
    layoutRels,
    masterPath: masterDoc ? masterPath : null,
    masterDoc,
    masterRels,
    theme,
    layoutPlaceholders: collectPlaceholders(layoutValid),
    masterPlaceholders: collectPlaceholders(masterDoc),
    masterClrMap: readClrMap(masterDoc ? childNamed(masterDoc.documentElement, 'clrMap') : null) || { ...DEFAULT_CLRMAP },
    layoutBgNode: getBgNode(layoutValid),
    masterBgNode: getBgNode(masterDoc),
  }
  cache.set(key, info)
  return info
}

// ---------- text model ----------

function createBaseTextStyle(ctx) {
  return {
    size: 1800, bold: false, italic: false, underline: false, strike: false,
    color: ctx.defaultTextColor, highlight: null,
    fontLatin: ctx.defaultFontLatin, fontEa: ctx.defaultFontEa,
    baseline: 0, caps: '', letterSpacing: 0,
  }
}
function parseRunStyle(rPr, base, ctx) {
  const style = { ...base }
  if (!rPr) return style
  const b = rPr.getAttribute('b')
  if (b !== null) style.bold = boolToken(b, false)
  const i = rPr.getAttribute('i')
  if (i !== null) style.italic = boolToken(i, false)
  const u = rPr.getAttribute('u')
  if (u !== null) style.underline = u !== 'none'
  const strike = rPr.getAttribute('strike')
  if (strike !== null) style.strike = strike !== 'noStrike'
  const sz = intAttr(rPr, 'sz', null, 100, 400000)
  if (sz !== null) style.size = sz
  const baseline = intAttr(rPr, 'baseline', null, -100000, 100000)
  if (baseline !== null) style.baseline = baseline
  const caps = rPr.getAttribute('cap')
  if (caps === 'all' || caps === 'small') style.caps = caps
  const spc = intAttr(rPr, 'spc', null, -100000, 100000)
  if (spc !== null) {
    const px = spc / 100 * PX_PER_PT
    if (Math.abs(px) > 0.01) style.letterSpacing = px.toFixed(2) + 'px'
  }
  const solid = childNamed(rPr, 'solidFill')
  if (solid) {
    const color = parseSolidFill(solid, ctx)
    if (color) style.color = cssColor(color)
  }
  const highlight = childNamed(rPr, 'highlight')
  if (highlight) {
    const color = parseColorChild(highlight, ctx)
    if (color) style.highlight = cssColor(color)
  }
  const latin = childNamed(rPr, 'latin')
  if (latin) {
    const value = resolveTypeface(latin.getAttribute('typeface'), ctx)
    if (value) style.fontLatin = value
  }
  const ea = childNamed(rPr, 'ea')
  if (ea) {
    const value = resolveTypeface(ea.getAttribute('typeface'), ctx)
    if (value) style.fontEa = value
  }
  return style
}
function findLevelPPr(lstStyle, lvl) {
  return lstStyle ? childNamed(lstStyle, 'lvl' + (lvl + 1) + 'pPr') : null
}
function toAlpha(n) {
  let out = ''
  let value = Math.max(1, n)
  while (value > 0) {
    const rem = (value - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    value = Math.floor((value - 1) / 26)
  }
  return out
}
function toRoman(n) {
  if (!Number.isInteger(n) || n <= 0 || n > 3999) return String(n)
  const table = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ]
  let value = n
  let out = ''
  for (const [amount, symbol] of table) {
    while (value >= amount) { out += symbol; value -= amount }
  }
  return out
}
function formatAutoNumber(type, n) {
  switch (type) {
    case 'arabicPeriod': return n + '.'
    case 'arabicParenR': return n + ')'
    case 'arabicParenBoth': return '(' + n + ')'
    case 'arabicPlain': return String(n)
    case 'alphaLcPeriod': return toAlpha(n).toLowerCase() + '.'
    case 'alphaUcPeriod': return toAlpha(n) + '.'
    case 'alphaLcParenR': return toAlpha(n).toLowerCase() + ')'
    case 'alphaUcParenR': return toAlpha(n) + ')'
    case 'romanLcPeriod': return toRoman(n).toLowerCase() + '.'
    case 'romanUcPeriod': return toRoman(n) + '.'
    case 'romanLcParenR': return toRoman(n).toLowerCase() + ')'
    case 'romanUcParenR': return toRoman(n) + ')'
    default: return n + '.'
  }
}
function parseBullet(propNodes, lvl, counters) {
  for (const node of propNodes) {
    if (!node) continue
    if (childNamed(node, 'buNone')) return null
    const buChar = childNamed(node, 'buChar')
    if (buChar) {
      const char = (buChar.getAttribute('char') || '•').slice(0, 4)
      if (char) return char
    }
    const auto = childNamed(node, 'buAutoNum')
    if (auto) {
      const type = auto.getAttribute('type') || 'arabicPeriod'
      const startAt = intAttr(auto, 'startAt', 1, 1, 10000)
      const key = lvl + '|' + type
      const value = counters.get(key) ?? startAt
      counters.set(key, value + 1)
      return formatAutoNumber(type, value).slice(0, 16)
    }
  }
  return null
}
function spacingPx(spcEl, sizePx, ctx) {
  if (!spcEl) return 0
  const pts = childNamed(spcEl, 'spcPts')
  if (pts) {
    const value = intAttr(pts, 'val', 0, 0, 100000)
    return clamp(value / 100 * PX_PER_PT, 0, ctx.H)
  }
  const pct = childNamed(spcEl, 'spcPct')
  if (pct) {
    const value = intAttr(pct, 'val', 0, 0, 100000)
    return clamp(sizePx * value / 100000, 0, ctx.H)
  }
  return 0
}
function parseParagraph(pEl, ctx, baseStyle, lstStyle, inheritedLstStyle, counters, fontScale) {
  const pPr = childNamed(pEl, 'pPr')
  const lvl = intAttr(pPr, 'lvl', 0, 0, 8)
  const lvlPPr = findLevelPPr(lstStyle, lvl)
  const inheritedLvlPPr = findLevelPPr(inheritedLstStyle, lvl)
  const propNodes = [pPr, lvlPPr, inheritedLvlPPr].filter(Boolean)
  const propAttr = name => {
    for (const node of propNodes) {
      const value = node.getAttribute(name)
      if (value !== null) return value
    }
    return null
  }
  const propChild = name => {
    for (const node of propNodes) {
      const child = childNamed(node, name)
      if (child) return child
    }
    return null
  }
  let base = { ...baseStyle }
  for (const list of [inheritedLstStyle, lstStyle]) {
    if (!list) continue
    const defPPr = childNamed(list, 'defPPr')
    if (defPPr) base = parseRunStyle(childNamed(defPPr, 'defRPr'), base, ctx)
  }
  for (const list of [inheritedLstStyle, lstStyle]) {
    const lp = findLevelPPr(list, lvl)
    if (lp) base = parseRunStyle(childNamed(lp, 'defRPr'), base, ctx)
  }
  base = parseRunStyle(childNamed(pPr, 'defRPr'), base, ctx)

  const runs = []
  let maxSize = base.size
  const pushRun = (rPr, text) => {
    const style = parseRunStyle(rPr, base, ctx)
    if (style.size > maxSize) maxSize = style.size
    if (!text) return
    if (text.length > MAX_RUN_TEXT) fail('单段文本过长，无法完整预览。')
    ctx.textBudget -= text.length
    if (ctx.textBudget < 0) fail('幻灯片文本过多，无法完整预览。')
    runs.push({ text, style })
  }
  for (const child of pEl.children) {
    if (child.localName === 'r') {
      const t = childNamed(child, 't')
      if (t) pushRun(childNamed(child, 'rPr'), t.textContent || '')
    } else if (child.localName === 'br') {
      const style = parseRunStyle(childNamed(child, 'rPr'), base, ctx)
      if (style.size > maxSize) maxSize = style.size
      runs.push({ br: true, style })
    } else if (child.localName === 'fld') {
      const t = childNamed(child, 't')
      if (t) pushRun(childNamed(child, 'rPr'), t.textContent || '')
    }
  }

  const alignRaw = propAttr('algn') || 'l'
  const align = alignRaw === 'ctr' ? 'center'
    : alignRaw === 'r' ? 'right'
      : (alignRaw === 'just' || alignRaw === 'dist' || alignRaw === 'thaiDist') ? 'justify' : 'left'
  const sizePx = Math.max(1, maxSize / 75 * fontScale)
  const marRaw = propAttr('marL')
  const marEmu = marRaw !== null ? parseEmu(marRaw) : null
  const marginLeft = clamp(marEmu !== null && marEmu >= 0 ? marEmu / EMU_PER_PX : lvl * 24, 0, ctx.W)
  const spaceBefore = spacingPx(propChild('spcBef'), sizePx, ctx)
  const spaceAfter = spacingPx(propChild('spcAft'), sizePx, ctx)
  let lineHeight = '1.25'
  const lnSpc = propChild('lnSpc')
  if (lnSpc) {
    const pct = childNamed(lnSpc, 'spcPct')
    const pts = childNamed(lnSpc, 'spcPts')
    if (pct) {
      const value = intAttr(pct, 'val', 100000, 1000, 1000000)
      lineHeight = Math.max(0.8, value / 100000 * 1.2).toFixed(3)
    } else if (pts) {
      const value = intAttr(pts, 'val', 0, 0, 100000)
      const px = clamp(value / 100 * PX_PER_PT * fontScale, 1, ctx.H)
      lineHeight = px.toFixed(2) + 'px'
    }
  }
  const bullet = parseBullet(propNodes, lvl, counters)
  return { align, lvl, marginLeft, spaceBefore, spaceAfter, lineHeight, bullet, runs }
}
function parseTextBody(txBody, ctx, inheritedLstStyle) {
  if (!txBody) return null
  const bodyPr = childNamed(txBody, 'bodyPr')
  const lstStyle = childNamed(txBody, 'lstStyle')
  let fontScale = 1
  const autoFit = bodyPr && childNamed(bodyPr, 'normAutofit')
  const scaleRaw = autoFit ? intAttr(autoFit, 'fontScale', null, 10000, 100000) : null
  if (scaleRaw !== null) fontScale = scaleRaw / 100000
  const maxInset = Math.max(ctx.W, ctx.H) * EMU_PER_PX
  const inset = (attr, fallback) => clamp(parseEmuOr(bodyPr?.getAttribute(attr), fallback), 0, maxInset) / EMU_PER_PX
  const body = {
    anchor: bodyPr?.getAttribute('anchor') || 't',
    wrap: bodyPr?.getAttribute('wrap') || 'square',
    vertical: bodyPr?.getAttribute('vert') || '',
    fontScale,
    insets: { l: inset('lIns', 91440), r: inset('rIns', 91440), t: inset('tIns', 45720), b: inset('bIns', 45720) },
  }
  const paragraphs = []
  const counters = new Map()
  const baseStyle = createBaseTextStyle(ctx)
  for (const pEl of txBody.children) {
    if (pEl.localName !== 'p') continue
    if (paragraphs.length >= 200) fail('文本框段落过多，无法完整预览。')
    paragraphs.push(parseParagraph(pEl, ctx, baseStyle, lstStyle, inheritedLstStyle, counters, fontScale))
  }
  return { body, paragraphs }
}
function textHasContent(text) {
  if (!text) return false
  for (const p of text.paragraphs) {
    if (p.bullet) return true
    for (const r of p.runs) if (r.br || r.text) return true
  }
  return false
}
function clampPreview(text, max) {
  if (text.length <= max) return text
  return text.slice(0, max - 1) + '…'
}
function paragraphLine(p) {
  let line = ''
  for (const run of p.runs) if (!run.br) line += run.text
  return line.replace(/\s+/g, ' ').trim()
}
function collectOutlineLines(text, ctx) {
  if (!text) return
  for (const p of text.paragraphs) {
    const line = paragraphLine(p)
    if (line && ctx.outlineLines.length < MAX_OUTLINE_LINES) ctx.outlineLines.push(clampPreview(line, 500))
  }
}
function collectShapeText(text, ctx, phType) {
  if (!text) return
  let firstLine = ''
  let maxSize = 0
  for (const p of text.paragraphs) {
    const line = paragraphLine(p)
    if (line && ctx.outlineLines.length < MAX_OUTLINE_LINES) ctx.outlineLines.push(clampPreview(line, 500))
    if (line && !firstLine) firstLine = line
    for (const run of p.runs) if (run.style.size > maxSize) maxSize = run.style.size
  }
  if (!firstLine) return
  const isTitle = phType === 'title' || phType === 'ctrTitle'
  const score = (isTitle ? 1e9 : 0) + maxSize
  if (!ctx.titleCandidate || score > ctx.titleCandidate.score) {
    ctx.titleCandidate = { score, text: clampPreview(firstLine, 300) }
  }
}

// ---------- shapes, groups, images, tables ----------

function getNvName(el) {
  const map = { sp: 'nvSpPr', pic: 'nvPicPr', graphicFrame: 'nvGraphicFramePr', cxnSp: 'nvCxnSpPr', grpSp: 'nvGrpSpPr' }
  return map[el.localName] || ''
}
function getCnvPr(el) {
  const nv = childNamed(el, getNvName(el))
  return nv ? childNamed(nv, 'cNvPr') : null
}
function shapeName(el) {
  const cNvPr = getCnvPr(el)
  const raw = cNvPr ? cNvPr.getAttribute('name') : null
  return typeof raw === 'string' ? clampPreview(raw.replace(/\s+/g, ' ').trim(), 120) : ''
}
function getPlaceholder(el) {
  const nv = childNamed(el, getNvName(el))
  const nvPr = nv && childNamed(nv, 'nvPr')
  const ph = nvPr && childNamed(nvPr, 'ph')
  if (!ph) return null
  return { type: ph.getAttribute('type') || 'obj', idx: ph.getAttribute('idx') }
}
function placeholderFamily(type) {
  if (type === 'title' || type === 'ctrTitle') return 'title'
  if (['body', 'subTitle', 'obj', 'objOnly', 'chart', 'tbl', 'dgm', 'media', 'pic', 'clipArt'].includes(type)) return 'body'
  return type
}
function findPlaceholderMatch(list, ph) {
  if (!list || !list.length) return null
  if (ph.idx !== null && ph.idx !== undefined) {
    const exact = list.find(item => item.idx === ph.idx)
    if (exact) return exact
  }
  const exactType = list.find(item => item.type === ph.type)
  if (exactType) return exactType
  const family = placeholderFamily(ph.type)
  return list.find(item => placeholderFamily(item.type) === family) || null
}
function resolvePlaceholderEntry(ph, ctx) {
  if (!ph) return { geom: null, lstStyle: null }
  const layout = findPlaceholderMatch(ctx.layoutPlaceholders, ph)
  const master = findPlaceholderMatch(ctx.masterPlaceholders, ph)
  return {
    geom: (layout && layout.geom) || (master && master.geom) || null,
    lstStyle: (layout && layout.lstStyle) || (master && master.lstStyle) || null,
  }
}
function fallbackPlaceholderBox(type, W, H) {
  switch (type) {
    case 'title':
    case 'ctrTitle':
      return { x: 0.08 * W, y: 0.08 * H, w: 0.84 * W, h: 0.16 * H }
    case 'subTitle':
      return { x: 0.14 * W, y: 0.27 * H, w: 0.72 * W, h: 0.12 * H }
    case 'body':
    case 'obj':
    case 'objOnly':
      return { x: 0.08 * W, y: 0.30 * H, w: 0.84 * W, h: 0.58 * H }
    case 'dt':
      return { x: 0.06 * W, y: 0.92 * H, w: 0.35 * W, h: 0.05 * H }
    case 'ftr':
      return { x: 0.35 * W, y: 0.92 * H, w: 0.35 * W, h: 0.05 * H }
    case 'sldNum':
      return { x: 0.80 * W, y: 0.92 * H, w: 0.14 * W, h: 0.05 * H }
    default:
      return { x: 0.08 * W, y: 0.12 * H, w: 0.84 * W, h: 0.60 * H }
  }
}
function fallbackFlowBox(ctx) {
  const slot = ctx.flowSlot++ % 6
  return { x: 0.07 * ctx.W, y: 0.10 * ctx.H + slot * 0.135 * ctx.H, w: 0.86 * ctx.W, h: 0.11 * ctx.H }
}
function bumpShape(ctx) {
  ctx.counts.total++
  ctx.slideShapeCount++
  if (ctx.slideShapeCount > MAX_SHAPES_PER_SLIDE) fail('单页元素过多，无法完整预览。')
  if (ctx.counts.total > MAX_TOTAL_SHAPES) fail('演示文稿元素过多，无法完整预览。')
}
function resolveBox(xfrmEl, mapper, ctx, phEntry, topLevel) {
  const raw = parseRawBox(xfrmEl)
  if (raw) return mapper.box(raw.x, raw.y, raw.cx, raw.cy)
  if (topLevel && phEntry && phEntry.geom) {
    const geom = phEntry.geom
    return mapper.box(geom.x, geom.y, geom.cx, geom.cy)
  }
  return null
}
function parseGeometry(spPr) {
  const prst = childNamed(spPr, 'prstGeom')
  const name = prst ? prst.getAttribute('prst') || '' : ''
  return name || 'rect'
}
function parseShape(el, mapper, ctx, topLevel) {
  bumpShape(ctx)
  const spPr = childNamed(el, 'spPr')
  const xfrm = spPr ? childNamed(spPr, 'xfrm') : null
  const ph = getPlaceholder(el)
  const phEntry = ph && topLevel ? resolvePlaceholderEntry(ph, ctx) : { geom: null, lstStyle: null }
  let box = resolveBox(xfrm, mapper, ctx, phEntry, topLevel)
  const txBody = childNamed(el, 'txBody')
  const text = txBody ? parseTextBody(txBody, ctx, phEntry.lstStyle) : null
  if (!box) {
    if (!topLevel) return null
    if (!textHasContent(text)) return null
    box = ph ? fallbackPlaceholderBox(ph.type, ctx.W, ctx.H) : fallbackFlowBox(ctx)
  }
  const meta = parseXfrmMeta(xfrm)
  const node = {
    kind: 'shape', ...box, rot: meta.rot,
    geometry: parseGeometry(spPr),
    fill: parseFillContainer(spPr, ctx),
    line: parseLine(spPr, ctx),
    text,
    name: shapeName(el),
  }
  // Text boxes from exporters often have no placeholder declaration.
  collectShapeText(text, ctx, ph?.type)
  return node
}
function parsePicture(el, mapper, ctx, topLevel) {
  bumpShape(ctx)
  const spPr = childNamed(el, 'spPr')
  const xfrm = spPr ? childNamed(spPr, 'xfrm') : null
  const ph = getPlaceholder(el)
  const phEntry = ph && topLevel ? resolvePlaceholderEntry(ph, ctx) : { geom: null, lstStyle: null }
  let box = resolveBox(xfrm, mapper, ctx, phEntry, topLevel)
  if (!box) {
    if (!topLevel) return null
    box = ph ? fallbackPlaceholderBox(ph.type, ctx.W, ctx.H) : fallbackFlowBox(ctx)
  }
  const blipFill = childNamed(el, 'blipFill') || (spPr ? childNamed(spPr, 'blipFill') : null)
  let src = null
  if (blipFill) {
    const blip = childNamed(blipFill, 'blip')
    if (blip) src = safeImage(ctx.pkg, ctx.slidePath, relationshipAttr(blip, 'embed'))
  }
  const cNvPr = getCnvPr(el)
  const altRaw = (cNvPr && (cNvPr.getAttribute('descr') || cNvPr.getAttribute('name'))) || ''
  const alt = clampPreview(altRaw.replace(/\s+/g, ' ').trim(), 200) || '幻灯片图片'
  const meta = parseXfrmMeta(xfrm)
  return {
    kind: 'pic', ...box, rot: meta.rot, flipH: meta.flipH, flipV: meta.flipV,
    src, alt, name: shapeName(el),
  }
}
function parseTableCell(tcEl, ctx) {
  const tcPr = childNamed(tcEl, 'tcPr')
  const txBody = childNamed(tcEl, 'txBody')
  const text = txBody ? parseTextBody(txBody, ctx, null) : null
  if (text) collectOutlineLines(text, ctx)
  const margins = {}
  const maxInset = Math.max(ctx.W, ctx.H) * EMU_PER_PX
  const margin = (attr, fallback) => clamp(parseEmuOr(tcPr?.getAttribute(attr), fallback), 0, maxInset) / EMU_PER_PX
  margins.l = margin('marL', 91440)
  margins.r = margin('marR', 91440)
  margins.t = margin('marT', 45720)
  margins.b = margin('marB', 45720)
  return {
    text,
    fill: parseFillContainer(tcPr, ctx),
    borders: {
      L: parseBorder(tcPr, 'lnL', ctx),
      R: parseBorder(tcPr, 'lnR', ctx),
      T: parseBorder(tcPr, 'lnT', ctx),
      B: parseBorder(tcPr, 'lnB', ctx),
    },
    anchor: tcPr?.getAttribute('anchor') || 't',
    margins,
  }
}
function parseTable(tblEl, box, ctx) {
  const gridEl = childNamed(tblEl, 'tblGrid')
  const colNodes = gridEl ? [...gridEl.children].filter(c => c.localName === 'gridCol') : []
  if (colNodes.length > MAX_TABLE_COLS) fail('表格列数过多，无法完整预览。')
  const trNodes = [...tblEl.children].filter(c => c.localName === 'tr')
  if (trNodes.length > MAX_TABLE_ROWS) fail('表格行数过多，无法完整预览。')
  let cellCount = 0
  const rawRows = trNodes.map(trEl => {
    const hEmu = parseEmu(trEl.getAttribute('h'))
    const cells = []
    for (const tc of trEl.children) {
      if (tc.localName !== 'tc') continue
      if (++cellCount > MAX_TABLE_CELLS) fail('表格单元格过多，无法完整预览。')
      cells.push(tc)
    }
    return { heightPx: hEmu !== null && hEmu > 0 ? hEmu / EMU_PER_PX : 0, cells }
  })
  let colCount = colNodes.length
  if (colCount === 0) {
    let maxCols = 1
    for (const row of rawRows) {
      let total = 0
      for (const tc of row.cells) {
        if (boolAttr(tc, 'hMerge') || boolAttr(tc, 'vMerge')) continue
        total += intAttr(tc, 'gridSpan', 1, 1, MAX_TABLE_COLS)
      }
      if (total > maxCols) maxCols = total
    }
    colCount = Math.min(MAX_TABLE_COLS, Math.max(1, maxCols))
  }
  const colWidths = colNodes.length
    ? colNodes.map(col => {
      const w = parseEmu(col.getAttribute('w'))
      return w !== null && w > 0 ? w / EMU_PER_PX : 1
    })
    : new Array(colCount).fill(1)
  while (colWidths.length < colCount) colWidths.push(1)
  const rowCount = rawRows.length
  const grid = Array.from({ length: rowCount }, () => new Array(colCount).fill(null))
  for (let r = 0; r < rowCount; r++) {
    let cursor = 0
    for (const tcEl of rawRows[r].cells) {
      if (boolAttr(tcEl, 'hMerge') || boolAttr(tcEl, 'vMerge')) continue
      let col = cursor
      while (col < colCount && grid[r][col] !== null) col++
      if (col >= colCount) break
      let colSpan = clamp(intAttr(tcEl, 'gridSpan', 1, 1, MAX_TABLE_COLS), 1, colCount - col)
      while (colSpan > 1 && grid[r].slice(col, col + colSpan).some(v => v !== null)) colSpan--
      let rowSpan = clamp(intAttr(tcEl, 'rowSpan', 1, 1, MAX_TABLE_ROWS), 1, rowCount - r)
      while (rowSpan > 1) {
        let free = true
        for (let rr = r + 1; rr < r + rowSpan && free; rr++) {
          for (let cc = col; cc < col + colSpan; cc++) {
            if (grid[rr][cc] !== null) { free = false; break }
          }
        }
        if (free) break
        rowSpan--
      }
      const cell = parseTableCell(tcEl, ctx)
      const info = { origin: { r, c: col }, colSpan, rowSpan, cell }
      for (let rr = r; rr < r + rowSpan; rr++) {
        for (let cc = col; cc < col + colSpan; cc++) grid[rr][cc] = info
      }
      cursor = col + colSpan
    }
  }
  return {
    colWidths,
    colCount,
    rowCount,
    rowHeights: rawRows.map(row => row.heightPx),
    grid,
  }
}
function parseGraphicFrame(el, mapper, ctx, topLevel) {
  bumpShape(ctx)
  const xfrm = childNamed(el, 'xfrm')
  const meta = parseXfrmMeta(xfrm)
  const ph = getPlaceholder(el)
  const phEntry = ph && topLevel ? resolvePlaceholderEntry(ph, ctx) : { geom: null, lstStyle: null }
  let box = resolveBox(xfrm, mapper, ctx, phEntry, topLevel)
  const graphic = childNamed(el, 'graphic')
  const graphicData = graphic ? childNamed(graphic, 'graphicData') : null
  const tbl = graphicData ? childNamed(graphicData, 'tbl') : null
  const uri = graphicData ? graphicData.getAttribute('uri') || '' : ''
  if (!box) {
    if (!topLevel) return null
    box = ph ? fallbackPlaceholderBox(ph.type, ctx.W, ctx.H) : fallbackFlowBox(ctx)
  }
  if (tbl) {
    return {
      kind: 'table', ...box, rot: meta.rot,
      table: parseTable(tbl, box, ctx),
      name: shapeName(el) || '表格',
    }
  }
  const label = uri.includes('/chart') ? '图表' : uri.includes('/diagram') ? 'SmartArt 图示' : '嵌入对象'
  return { kind: 'unsupported', ...box, rot: meta.rot, label: '暂不支持预览' + label }
}
function parseGroup(el, mapper, ctx, topLevel) {
  bumpShape(ctx)
  ctx.groupDepth++
  if (ctx.groupDepth > 16) fail('幻灯片分组嵌套过深，无法预览。')
  try {
    const grpSpPr = childNamed(el, 'grpSpPr')
    const xfrm = grpSpPr ? childNamed(grpSpPr, 'xfrm') : null
    const raw = parseRawBox(xfrm)
    const chOffEl = xfrm ? childNamed(xfrm, 'chOff') : null
    const chExtEl = xfrm ? childNamed(xfrm, 'chExt') : null
    const chX = parseEmu(chOffEl?.getAttribute('x')) ?? 0
    const chY = parseEmu(chOffEl?.getAttribute('y')) ?? 0
    const chW = parseEmu(chExtEl?.getAttribute('cx'))
    const chH = parseEmu(chExtEl?.getAttribute('cy'))
    let gb = null
    if (raw) {
      gb = mapper.box(raw.x, raw.y, raw.cx, raw.cy)
    } else if (chW !== null && chW > 0 && chH !== null && chH > 0) {
      gb = mapper.box(chX, chY, chW, chH)
    } else if (topLevel) {
      gb = fallbackPlaceholderBox('obj', ctx.W, ctx.H)
    } else {
      return null
    }
    const safeChW = chW !== null && chW > 0 ? chW : Math.max(1, gb.w * EMU_PER_PX)
    const safeChH = chH !== null && chH > 0 ? chH : Math.max(1, gb.h * EMU_PER_PX)
    const sx = gb.w / safeChW
    const sy = gb.h / safeChH
    const childMapper = {
      box: (x, y, cx, cy) => ({ x: (x - chX) * sx, y: (y - chY) * sy, w: cx * sx, h: cy * sy }),
    }
    const children = parseTreeChildren(el, childMapper, ctx, false)
    if (!children.length) return null
    const meta = parseXfrmMeta(xfrm)
    return { kind: 'group', ...gb, rot: meta.rot, children }
  } finally {
    ctx.groupDepth--
  }
}
function parseConnector(el, mapper, ctx, topLevel) {
  bumpShape(ctx)
  const spPr = childNamed(el, 'spPr')
  const xfrm = spPr ? childNamed(spPr, 'xfrm') : null
  const raw = parseRawBox(xfrm, true)
  let box = raw ? mapper.box(raw.x, raw.y, raw.cx, raw.cy) : null
  if (!box) {
    if (!topLevel) return null
    box = fallbackFlowBox(ctx)
  }
  const line = parseLine(spPr, ctx)
  if (!line) return null
  const meta = parseXfrmMeta(xfrm)
  return { kind: 'connector', ...box, rot: meta.rot, flipH: meta.flipH, flipV: meta.flipV, line }
}
function parseTreeChildren(container, mapper, ctx, topLevel) {
  const out = []
  for (const el of container.children) {
    let node = null
    switch (el.localName) {
      case 'sp': node = parseShape(el, mapper, ctx, topLevel); break
      case 'pic': node = parsePicture(el, mapper, ctx, topLevel); break
      case 'grpSp': node = parseGroup(el, mapper, ctx, topLevel); break
      case 'graphicFrame': node = parseGraphicFrame(el, mapper, ctx, topLevel); break
      case 'cxnSp': node = parseConnector(el, mapper, ctx, topLevel); break
      default: break
    }
    if (node) out.push(node)
  }
  return out
}

// ---------- slide parsing & presentation ----------

function loadPresentation(pkg) {
  let presPath = null
  let presDoc = null
  const rootDoc = safeXml(pkg, '_rels/.rels')
  if (rootDoc && rootDoc.documentElement) {
    for (const child of rootDoc.documentElement.children) {
      if (child.localName !== 'Relationship') continue
      const type = child.getAttribute('Type') || ''
      if (!type.endsWith('/officeDocument')) continue
      if ((child.getAttribute('TargetMode') || '').toLowerCase() === 'external') continue
      const path = safeRelated(pkg, '', child.getAttribute('Id'))
      if (!path) continue
      const doc = safeXml(pkg, path)
      if (doc && doc.documentElement && doc.documentElement.localName === 'presentation') {
        presPath = path
        presDoc = doc
        break
      }
    }
  }
  if (!presDoc) {
    const doc = safeXml(pkg, 'ppt/presentation.xml')
    if (doc && doc.documentElement && doc.documentElement.localName === 'presentation') {
      presPath = 'ppt/presentation.xml'
      presDoc = doc
    } else if (doc && doc.documentElement) {
      fail('演示文稿结构无效，无法预览。')
    } else {
      fail('缺少 PowerPoint 演示文稿内容，无法预览。')
    }
  }
  const root = presDoc.documentElement
  const sldSz = childNamed(root, 'sldSz')
  let slideCx = parseEmu(sldSz?.getAttribute('cx'))
  let slideCy = parseEmu(sldSz?.getAttribute('cy'))
  if (slideCx === null || slideCy === null || slideCx < 914400 || slideCy < 914400 ||
      slideCx > 50000000 || slideCy > 50000000) {
    slideCx = DEFAULT_SLIDE_CX
    slideCy = DEFAULT_SLIDE_CY
  }
  const rels = readRels(pkg, presPath)
  const slides = []
  const sldIdLst = childNamed(root, 'sldIdLst')
  if (sldIdLst) {
    for (const sldId of sldIdLst.children) {
      if (sldId.localName !== 'sldId') continue
      if (slides.length >= MAX_SLIDES) fail('幻灯片数量过多，无法完整预览。')
      const id = relationshipAttr(sldId, 'id')
      const path = id ? safeRelated(pkg, presPath, id) : null
      slides.push({ path })
    }
  }
  return { presPath, slideCx, slideCy, slides }
}
function speakerNotes(pkg, slidePath, rels) {
  const path = findRelPath(pkg, slidePath, rels, 'notesSlide')
  const root = path && safeXml(pkg, path)?.documentElement
  if (root?.localName !== 'notes') return ''
  const tree = childNamed(childNamed(root, 'cSld'), 'spTree')
  const lines = []
  for (const shape of tree?.children ?? []) {
    // Slide image, date, footer and automatic page number are not speaker text.
    if (shape.localName !== 'sp' || getPlaceholder(shape)?.type !== 'body') continue
    for (const para of childNamed(shape, 'txBody')?.children ?? []) {
      if (para.localName !== 'p') continue
      let line = ''
      for (const run of para.children) {
        if (run.localName === 'br') line += '\n'
        if (run.localName === 'r' || run.localName === 'fld') line += childNamed(run, 't')?.textContent ?? ''
      }
      lines.push(line)
    }
  }
  return lines.join('\n').trim()
}
function parseSlide(pkg, slidePath, slideCx, slideCy, cache, index, counts) {
  if (!slidePath) fail('幻灯片文件缺失，无法预览。')
  const doc = pkg.xml(slidePath)
  const root = doc && doc.documentElement
  if (!root || root.localName !== 'sld') fail('幻灯片结构无效，无法预览。')
  const rels = readRels(pkg, slidePath)
  const info = inheritanceFor(pkg, slidePath, rels, cache)
  const W = slideCx / EMU_PER_PX
  const H = slideCy / EMU_PER_PX
  const ovr = childNamed(root, 'clrMapOvr')
  const override = ovr ? childNamed(ovr, 'overrideClrMapping') : null
  const clrMap = readClrMap(override) || info.masterClrMap
  const scheme = buildScheme(info.theme.palette, clrMap)
  const ctx = {
    pkg, slidePath, W, H, counts, slideShapeCount: 0,
    themeFonts: info.theme.fonts, scheme,
    defaultTextColor: cssColor(scheme.get('tx1') || rgba(DOC_FALLBACK_INK)),
    defaultFontLatin: info.theme.fonts.minorLatin || '',
    defaultFontEa: info.theme.fonts.minorEa || '',
    resolveImage: id => safeImage(pkg, slidePath, id),
    layoutPlaceholders: info.layoutPlaceholders,
    masterPlaceholders: info.masterPlaceholders,
    groupDepth: 0, flowSlot: 0, textBudget: MAX_SLIDE_TEXT,
    outlineLines: [], titleCandidate: null,
  }
  const slideMapper = {
    box: (x, y, cx, cy) => ({ x: x / EMU_PER_PX, y: y / EMU_PER_PX, w: cx / EMU_PER_PX, h: cy / EMU_PER_PX }),
  }
  const cSld = childNamed(root, 'cSld')
  const spTree = cSld ? childNamed(cSld, 'spTree') : null
  const nodes = spTree ? parseTreeChildren(spTree, slideMapper, ctx, true) : []
  let bg = parseBg(getBgNode(doc), ctx)
  if (!bg && info.layoutBgNode && info.layoutPath) {
    const layoutCtx = { ...ctx, resolveImage: id => safeImage(pkg, info.layoutPath, id) }
    bg = parseBg(info.layoutBgNode, layoutCtx)
  }
  if (!bg && info.masterBgNode && info.masterPath) {
    const masterCtx = { ...ctx, resolveImage: id => safeImage(pkg, info.masterPath, id) }
    bg = parseBg(info.masterBgNode, masterCtx)
  }
  if (!bg) bg = { color: DOC_FALLBACK_BG, image: null }
  const cSldName = (cSld?.getAttribute('name') || '').replace(/\s+/g, ' ').trim()
  const title = ctx.titleCandidate?.text || clampPreview(cSldName, 160) || '第 ' + (index + 1) + ' 页'
  return { nodes, bg, title, notes: speakerNotes(pkg, slidePath, rels), outlineLines: ctx.outlineLines.slice(0, MAX_OUTLINE_LINES) }
}

// ---------- DOM rendering ----------

function applyBox(el, node) {
  el.style.position = 'absolute'
  el.style.left = node.x.toFixed(2) + 'px'
  el.style.top = node.y.toFixed(2) + 'px'
  el.style.width = Math.max(0, node.w).toFixed(2) + 'px'
  el.style.height = Math.max(0, node.h).toFixed(2) + 'px'
  if (node.rot) el.style.transform = 'rotate(' + node.rot.toFixed(2) + 'deg)'
}
function applyGeometry(el, geometry, w, h) {
  const minSide = Math.max(0, Math.min(w, h))
  switch (geometry) {
    case 'roundRect':
      el.style.borderRadius = (minSide * 0.1667).toFixed(2) + 'px'
      break
    case 'ellipse':
    case 'circle':
      el.style.borderRadius = '50%'
      break
    case 'triangle':
      el.style.clipPath = 'polygon(50% 0%, 100% 100%, 0% 100%)'
      break
    case 'rtTriangle':
      el.style.clipPath = 'polygon(0% 0%, 100% 100%, 0% 100%)'
      break
    case 'diamond':
      el.style.clipPath = 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)'
      break
    case 'parallelogram':
      el.style.clipPath = 'polygon(22% 0%, 100% 0%, 78% 100%, 0% 100%)'
      break
    case 'trapezoid':
      el.style.clipPath = 'polygon(22% 0%, 78% 0%, 100% 100%, 0% 100%)'
      break
    case 'pentagon':
      el.style.clipPath = 'polygon(50% 0%, 100% 38%, 82% 100%, 18% 100%, 0% 38%)'
      break
    case 'hexagon':
      el.style.clipPath = 'polygon(25% 0%, 75% 0%, 100% 50%, 75% 100%, 25% 100%, 0% 50%)'
      break
    case 'octagon':
      el.style.clipPath = 'polygon(30% 0%, 70% 0%, 100% 30%, 100% 70%, 70% 100%, 30% 100%, 0% 70%, 0% 30%)'
      break
    case 'star5':
      el.style.clipPath = 'polygon(50% 0%, 61% 35%, 98% 35%, 68% 57%, 79% 91%, 50% 70%, 21% 91%, 32% 57%, 2% 35%, 39% 35%)'
      break
    case 'homePlate':
      el.style.clipPath = 'polygon(0% 0%, 80% 0%, 100% 50%, 80% 100%, 0% 100%)'
      break
    case 'chevron':
      el.style.clipPath = 'polygon(0% 0%, 75% 0%, 100% 50%, 75% 100%, 0% 100%, 25% 50%)'
      break
    case 'rightArrow':
      el.style.clipPath = 'polygon(0% 25%, 70% 25%, 70% 0%, 100% 50%, 70% 100%, 70% 75%, 0% 75%)'
      break
    default:
      break
  }
}
function buildFontFamily(style) {
  const names = []
  if (style.fontEa) names.push(style.fontEa)
  if (style.fontLatin && style.fontLatin !== style.fontEa) names.push(style.fontLatin)
  if (!names.length) return 'var(--font-body)'
  return names.map(name => '"' + name.replace(/"/g, '') + '"').join(', ') + ', var(--font-body)'
}
function applyRunStyle(span, style, fontScale) {
  const px = Math.max(1, style.size / 75 * fontScale)
  span.style.fontSize = px.toFixed(2) + 'px'
  span.style.fontWeight = style.bold ? '700' : '400'
  if (style.italic) span.style.fontStyle = 'italic'
  const deco = []
  if (style.underline) deco.push('underline')
  if (style.strike) deco.push('line-through')
  if (deco.length) span.style.textDecoration = deco.join(' ')
  span.style.color = style.color
  if (style.highlight) span.style.backgroundColor = style.highlight
  span.style.fontFamily = buildFontFamily(style)
  if (style.letterSpacing) span.style.letterSpacing = style.letterSpacing
  if (style.caps === 'all') span.style.textTransform = 'uppercase'
  else if (style.caps === 'small') span.style.fontVariantCaps = 'small-caps'
  if (style.baseline > 0) span.style.verticalAlign = 'super'
  else if (style.baseline < 0) span.style.verticalAlign = 'sub'
}
function renderRuns(container, runs, fontScale) {
  for (const run of runs) {
    if (run.br) {
      container.append(document.createElement('br'))
      continue
    }
    const span = make('span', 'pptx-r')
    span.textContent = run.text
    applyRunStyle(span, run.style, fontScale)
    container.append(span)
  }
}
function renderParagraph(p, fontScale) {
  const el = make('div', 'pptx-p')
  el.style.textAlign = p.align
  el.style.marginLeft = p.marginLeft.toFixed(2) + 'px'
  el.style.marginTop = p.spaceBefore.toFixed(2) + 'px'
  el.style.marginBottom = p.spaceAfter.toFixed(2) + 'px'
  el.style.lineHeight = p.lineHeight
  if (p.bullet) {
    el.classList.add('has-bullet')
    const bullet = make('span', 'pptx-bullet', p.bullet)
    bullet.setAttribute('aria-hidden', 'true')
    bullet.style.fontSize = Math.max(1, (p.runs.find(r => r.style)?.style.size || 1800) / 75 * fontScale).toFixed(2) + 'px'
    const body = make('span', 'pptx-p-body')
    renderRuns(body, p.runs, fontScale)
    el.append(bullet, body)
  } else {
    renderRuns(el, p.runs, fontScale)
  }
  if (!p.runs.length) el.append(document.createElement('br'))
  return el
}
function renderTextBlock(text, options = {}) {
  const body = text.body
  const root = make('div', 'pptx-text' + (options.cell ? ' is-cell' : ''))
  if (options.cell) {
    root.style.justifyContent = 'flex-start'
  } else {
    const insets = options.insets || body.insets
    root.style.padding = insets.t.toFixed(2) + 'px ' + insets.r.toFixed(2) + 'px ' +
      insets.b.toFixed(2) + 'px ' + insets.l.toFixed(2) + 'px'
    const anchor = body.anchor
    root.style.justifyContent = anchor === 'ctr' || anchor === 'middle' ? 'center'
      : anchor === 'b' ? 'flex-end' : 'flex-start'
  }
  if (body.wrap === 'none') root.style.whiteSpace = 'nowrap'
  if (body.vertical === 'vert' || body.vertical === 'eaVert') root.style.writingMode = 'vertical-rl'
  else if (body.vertical === 'vert270') root.style.writingMode = 'vertical-lr'
  for (const p of text.paragraphs) root.append(renderParagraph(p, body.fontScale))
  return root
}
function renderShape(node) {
  const el = make('div', 'pptx-shape')
  applyBox(el, node)
  const geom = make('div', 'pptx-geom')
  applyGeometry(geom, node.geometry, node.w, node.h)
  applyFillStyle(geom, node.fill)
  if (node.line) {
    geom.style.border = node.line.width.toFixed(2) + 'px ' + node.line.style + ' ' + node.line.color
  }
  el.append(geom)
  if (node.text && node.text.paragraphs.length) {
    const text = renderTextBlock(node.text)
    el.append(text)
  }
  return el
}
function applyMissingStyle(el) {
  el.style.backgroundColor = DOC_MISSING_BG
  el.style.color = '#555555'
  el.style.border = DOC_MISSING_BORDER
}
function renderPicture(node) {
  if (node.src) {
    const img = document.createElement('img')
    img.className = 'pptx-pic'
    applyBox(img, node)
    const transforms = []
    if (node.rot) transforms.push('rotate(' + node.rot.toFixed(2) + 'deg)')
    if (node.flipH) transforms.push('scaleX(-1)')
    if (node.flipV) transforms.push('scaleY(-1)')
    if (transforms.length) img.style.transform = transforms.join(' ')
    img.src = node.src
    img.alt = node.alt
    img.draggable = false
    img.decoding = 'async'
    return img
  }
  const box = make('div', 'pptx-pic-missing', '图片无法显示')
  applyBox(box, node)
  applyMissingStyle(box)
  if (node.rot) box.style.transform = 'rotate(' + node.rot.toFixed(2) + 'deg)'
  box.setAttribute('role', 'img')
  box.setAttribute('aria-label', node.alt + '（无法显示）')
  return box
}
function renderTableCell(cell, tagName) {
  const td = document.createElement(tagName)
  td.className = 'pptx-td'
  applyFillStyle(td, cell.fill)
  const borders = cell.borders
  td.style.borderTop = borderCss(borders.T)
  td.style.borderRight = borderCss(borders.R)
  td.style.borderBottom = borderCss(borders.B)
  td.style.borderLeft = borderCss(borders.L)
  td.style.padding = cell.margins.t.toFixed(2) + 'px ' + cell.margins.r.toFixed(2) + 'px ' +
    cell.margins.b.toFixed(2) + 'px ' + cell.margins.l.toFixed(2) + 'px'
  td.style.verticalAlign = cell.anchor === 'ctr' || cell.anchor === 'middle' ? 'middle'
    : cell.anchor === 'b' ? 'bottom' : 'top'
  if (cell.text && textHasContent(cell.text)) td.append(renderTextBlock(cell.text, { cell: true }))
  return td
}
function renderTable(node) {
  const el = make('div', 'pptx-table-wrap')
  applyBox(el, node)
  const table = document.createElement('table')
  table.className = 'pptx-table'
  table.style.width = Math.max(1, node.w).toFixed(2) + 'px'
  table.setAttribute('aria-label', node.name || '幻灯片表格')
  const tableData = node.table
  const colgroup = document.createElement('colgroup')
  const totalWidth = tableData.colWidths.reduce((sum, width) => sum + width, 0)
  for (let c = 0; c < tableData.colCount; c++) {
    const col = document.createElement('col')
    const width = tableData.colWidths[c] || 1
    col.style.width = (width / (totalWidth || 1) * 100).toFixed(4) + '%'
    colgroup.append(col)
  }
  table.append(colgroup)
  const tbody = document.createElement('tbody')
  const rawSum = tableData.rowHeights.reduce((sum, height) => sum + height, 0)
  const rowScale = rawSum > 0 ? node.h / rawSum : 1
  for (let r = 0; r < tableData.rowCount; r++) {
    const tr = document.createElement('tr')
    const rowHeight = rawSum > 0 ? tableData.rowHeights[r] * rowScale : (node.h / Math.max(1, tableData.rowCount))
    tr.style.height = Math.max(1, rowHeight).toFixed(2) + 'px'
    for (let c = 0; c < tableData.colCount; c++) {
      const info = tableData.grid[r][c]
      if (info) {
        if (info.origin.r !== r || info.origin.c !== c) continue
        const td = renderTableCell(info.cell, 'td')
        if (info.colSpan > 1) td.colSpan = info.colSpan
        if (info.rowSpan > 1) td.rowSpan = info.rowSpan
        tr.append(td)
      } else {
        const td = document.createElement('td')
        td.className = 'pptx-td is-empty'
        td.style.border = '1px solid ' + DOC_FALLBACK_TABLE_LINE
        tr.append(td)
      }
    }
    tbody.append(tr)
  }
  table.append(tbody)
  el.append(table)
  return el
}
function renderConnector(node) {
  const el = make('div', 'pptx-connector')
  applyBox(el, node)
  const rawW = Math.max(0, node.w)
  const rawH = Math.max(0, node.h)
  const w = Math.max(1, rawW)
  const h = Math.max(1, rawH)
  el.style.width = w.toFixed(2) + 'px'
  el.style.height = h.toFixed(2) + 'px'
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 ' + w.toFixed(2) + ' ' + h.toFixed(2))
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', '100%')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const line = document.createElementNS(SVG_NS, 'line')
  line.setAttribute('x1', String(node.flipH ? rawW : 0))
  line.setAttribute('y1', String(node.flipV ? rawH : 0))
  line.setAttribute('x2', String(node.flipH ? 0 : rawW))
  line.setAttribute('y2', String(node.flipV ? 0 : rawH))
  line.setAttribute('stroke', node.line.color)
  line.setAttribute('stroke-width', node.line.width.toFixed(2))
  line.setAttribute('stroke-linecap', 'round')
  if (node.line.style === 'dashed') line.setAttribute('stroke-dasharray', '6 4')
  else if (node.line.style === 'dotted') line.setAttribute('stroke-dasharray', '2 3')
  svg.append(line)
  el.append(svg)
  return el
}
function renderNode(node) {
  switch (node.kind) {
    case 'shape': return renderShape(node)
    case 'pic': return renderPicture(node)
    case 'table': return renderTable(node)
    case 'connector': return renderConnector(node)
    case 'group': {
      const el = make('div', 'pptx-group')
      applyBox(el, node)
      for (const child of node.children) el.append(renderNode(child))
      return el
    }
    case 'unsupported': {
      const el = make('div', 'pptx-unsupported', node.label)
      applyBox(el, node)
      applyMissingStyle(el)
      return el
    }
    default:
      return null
  }
}
function applyBackground(canvas, bg) {
  canvas.style.backgroundColor = bg?.color || DOC_FALLBACK_BG
  if (bg?.image) {
    canvas.style.backgroundImage = bg.image
    canvas.style.backgroundRepeat = 'no-repeat'
    canvas.style.backgroundSize = bg.imageSize || 'cover'
  }
}
function renderSlideNodes(canvas, nodes) {
  for (const node of nodes) {
    const el = renderNode(node)
    if (el) canvas.append(el)
  }
}

// ---------- icons & UI ----------

function icon(paths) {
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
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

export function renderPptx(pkg, root) {
  root.replaceChildren()
  const presentation = loadPresentation(pkg)
  const Wpx = presentation.slideCx / EMU_PER_PX
  const Hpx = presentation.slideCy / EMU_PER_PX
  const cache = new Map()
  const counts = { total: 0 }
  const slides = presentation.slides.map((entry, index) => {
    try {
      const model = parseSlide(pkg, entry.path, presentation.slideCx, presentation.slideCy, cache, index, counts)
      return { index, error: null, ...model }
    } catch (error) {
      return {
        index,
        error: messageOf(error, '幻灯片内容无效，无法预览。'),
        nodes: [],
        bg: null,
        title: '第 ' + (index + 1) + ' 页',
        outlineLines: [],
      }
    }
  })

  const view = make('section', 'pptx-view')
  view.setAttribute('aria-label', 'PowerPoint 演示文稿预览')
  const bar = make('header', 'pptx-bar')
  function control(label, paths, className = '') {
    const btn = make('button', 'icon-btn ' + className)
    btn.type = 'button'
    btn.title = label
    btn.setAttribute('aria-label', label)
    btn.append(icon(paths))
    return btn
  }
  const outlineToggle = control('缩略图', ['M3 4h18v16H3z', 'M9 4v16'], 'pptx-outline-toggle')
  outlineToggle.setAttribute('aria-controls', 'pptx-outline')
  const pager = make('div', 'pptx-pager')
  pager.setAttribute('role', 'group')
  pager.setAttribute('aria-label', '幻灯片翻页')
  const prevBtn = control('上一页', ['m15 18-6-6 6-6'])
  const nextBtn = control('下一页', ['m9 18 6-6-6-6'])
  const pageInput = document.createElement('input')
  pageInput.type = 'text'
  pageInput.inputMode = 'numeric'
  pageInput.autocomplete = 'off'
  pageInput.spellcheck = false
  pageInput.className = 'pptx-page-input'
  pageInput.setAttribute('aria-label', '跳转到页码')
  const pageTotal = make('span', 'pptx-page-total')
  const goBtn = control('跳转', ['M20 5v10H4m6-6-6 6 6 6'], 'pptx-go')
  const pageError = make('span', 'pptx-page-error')
  pageError.id = 'pptx-page-error'
  pageError.setAttribute('role', 'status')
  pageError.hidden = true
  pageInput.setAttribute('aria-describedby', 'pptx-page-error')
  pager.append(prevBtn, pageInput, pageTotal, goBtn, nextBtn)
  const zoom = make('div', 'pptx-zoom')
  const minus = control('缩小', ['M5 12h14'])
  const plus = control('放大', ['M5 12h14', 'M12 5v14'])
  const fit = control('适应窗口', ['M8 4H3v5m13-5h5v5M3 15v5h5m13-5v5h-5'], 'pptx-fit')
  const percent = make('span', 'pptx-percent')
  fit.append(make('span', 'pptx-fit-label', '适应窗口'), percent)
  zoom.append(minus, fit, plus)
  const modes = make('div', 'pptx-modes')
  const grid = control('网格总览', ['M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'])
  const play = control('演示模式', ['M5 3 20 12 5 21Z'], 'pptx-play')
  play.append(make('span', null, '演示'))
  play.title = document.fullscreenEnabled ? '从当前页全屏演示' : '从当前页在面板内演示'
  modes.append(grid, play)
  bar.append(outlineToggle, pager, zoom, modes, pageError)

  const body = make('div', 'pptx-body')
  const outline = make('aside', 'pptx-outline')
  outline.id = 'pptx-outline'
  outline.setAttribute('aria-label', '幻灯片缩略图')
  const outlineList = make('ol', 'pptx-outline-list')
  outline.append(outlineList)
  const detail = make('div', 'pptx-detail')
  const notes = make('details', 'pptx-notes')
  const summary = make('summary', null, '演讲者备注')
  summary.prepend(icon(['m9 18 6-6-6-6']))
  const notesText = make('div', 'pptx-notes-text')
  notes.append(summary, notesText)
  const exit = control('退出演示', ['M6 6l12 12M6 18 18 6'], 'pptx-exit')
  exit.prepend(make('span', null, 'Esc 退出'))
  const stage = make('div', 'pptx-stage')
  stage.tabIndex = 0
  stage.setAttribute('role', 'region')
  stage.setAttribute('aria-label', '幻灯片画布')
  detail.append(stage, notes, exit)
  body.append(outline, detail)
  view.append(bar, body)

  const liveStatus = make('div', 'pptx-sr')
  liveStatus.setAttribute('aria-live', 'polite')
  liveStatus.setAttribute('aria-atomic', 'true')
  view.append(liveStatus)
  root.append(view)

  const state = {
    active: 0,
    outlineOpen: null,
    mode: 'single',
    zoom: null,
    scale: 1,
    currentFrame: null,
    currentCanvas: null,
    currentNote: null,
  }
  const outlineButtons = []

  function clearPageError() {
    pageInput.removeAttribute('aria-invalid')
    pageError.textContent = ''
    pageError.hidden = true
  }
  function showPageError(message) {
    pageInput.setAttribute('aria-invalid', 'true')
    pageError.textContent = message
    pageError.hidden = false
  }
  function canvasFor(slide) {
    const canvas = make('div', 'pptx-canvas')
    canvas.style.width = Wpx + 'px'
    canvas.style.height = Hpx + 'px'
    applyBackground(canvas, slide.bg)
    renderSlideNodes(canvas, slide.nodes)
    return canvas
  }
  // The rail and overview share one list. Only nearby thumbnails need slide DOM.
  const thumbSize = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) {
      if (target.firstChild) target.firstChild.style.transform = 'scale(' + contentRect.width / Wpx + ')'
    }
  })
  const visibility = new IntersectionObserver(entries => {
    for (const { target, isIntersecting, boundingClientRect } of entries) {
      if (isIntersecting) {
        // Set the initial scale before painting, even on fast scrolls.
        if (!target.firstChild) {
          const canvas = canvasFor(slides[target.dataset.index])
          canvas.style.transform = 'scale(' + boundingClientRect.width / Wpx + ')'
          target.append(canvas)
        }
        thumbSize.observe(target)
      } else {
        thumbSize.unobserve(target)
        target.replaceChildren()
      }
    }
  }, { root: outline, rootMargin: '160px' })
  function buildOutline() {
    slides.forEach((slide, index) => {
      const li = make('li')
      const btn = make('button', 'pptx-outline-item')
      btn.type = 'button'
      btn.title = slide.title
      const num = make('span', 'pptx-outline-num', String(index + 1))
      const thumb = make('span', 'pptx-thumb')
      thumb.style.aspectRatio = Wpx + ' / ' + Hpx
      if (slide.error) {
        thumb.append(make('span', 'pptx-outline-error', '无法读取'))
      } else {
        thumb.dataset.index = index
        thumb.setAttribute('aria-hidden', 'true')
        visibility.observe(thumb)
      }
      const text = make('span', 'pptx-outline-description')
      text.append(make('span', 'pptx-outline-title', slide.title))
      for (const line of slide.outlineLines.filter(line => line !== slide.title).slice(0, 4)) {
        text.append(make('span', 'pptx-outline-line', line))
      }
      btn.append(num, thumb, text)
      btn.onclick = () => {
        const fromGrid = state.mode === 'grid'
        state.mode = 'single'
        goTo(index)
        if (fromGrid) stage.focus({ preventScroll: true })
      }
      li.append(btn)
      outlineList.append(li)
      outlineButtons.push(btn)
    })
  }
  function measure() {
    if (state.mode === 'grid' || !stage.isConnected || !state.currentFrame || !state.currentCanvas) return
    const style = getComputedStyle(stage)
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
    const availW = Math.max(1, stage.clientWidth - (Number.isFinite(padX) ? padX : 0))
    let availH = Math.max(1, stage.clientHeight - (Number.isFinite(padY) ? padY : 0))
    if (state.currentNote && state.mode !== 'show') {
      availH = Math.max(1, availH - state.currentNote.offsetHeight - 8)
    }
    const auto = Math.min(availW / Wpx, availH / Hpx)
    const scale = state.mode === 'show' || state.zoom === null ? auto : state.zoom / 100
    percent.textContent = Math.round(scale * 100) + '%'
    fit.setAttribute('aria-description', '当前缩放 ' + percent.textContent)
    minus.disabled = scale <= 0.1
    plus.disabled = scale >= 4
    fit.setAttribute('aria-pressed', String(state.zoom === null))
    state.currentFrame.style.width = (Wpx * scale).toFixed(2) + 'px'
    state.currentFrame.style.height = (Hpx * scale).toFixed(2) + 'px'
    state.currentCanvas.style.transform = 'scale(' + scale.toFixed(5) + ')'
    state.scale = scale
  }
  let measureFrame = 0
  function scheduleMeasure() {
    if (measureFrame) return
    measureFrame = requestAnimationFrame(() => {
      measureFrame = 0
      measure()
    })
  }
  function buildSlideError(slide, index) {
    const box = make('div', 'pptx-slide-error')
    box.setAttribute('role', 'alert')
    box.append(make('h2', null, '第 ' + (index + 1) + ' 页无法读取'))
    box.append(make('p', 'pptx-slide-error-msg', slide.error))
    box.append(make('p', 'pptx-slide-error-hint',
      slides.length > 1 ? '可使用上一页、下一页或缩略图查看其他页。' : '请检查文件内容后重新打开。'))
    return box
  }
  function buildEmptyState() {
    const box = make('div', 'pptx-empty-state')
    box.append(make('h2', null, '此演示文稿没有幻灯片'))
    box.append(make('p', null, '文件中没有可预览的幻灯片内容。'))
    return box
  }
  function renderActiveSlide() {
    stage.replaceChildren()
    stage.scrollTo(0, 0)
    notesText.textContent = slides[state.active]?.notes || ''
    notes.scrollTop = 0
    state.currentFrame = null
    state.currentCanvas = null
    state.currentNote = null
    if (!slides.length) {
      stage.append(buildEmptyState())
      return
    }
    const slide = slides[state.active]
    if (slide.error) {
      stage.append(buildSlideError(slide, state.active))
      return
    }
    const col = make('div', 'pptx-stage-col')
    const frame = make('div', 'pptx-frame')
    const canvas = canvasFor(slide)
    frame.append(canvas)
    col.append(frame)
    if (!slide.nodes.length) {
      const note = make('p', 'pptx-empty-note', '此页没有可显示的内容。')
      state.currentNote = note
      col.append(note)
    }
    stage.append(col)
    state.currentFrame = frame
    state.currentCanvas = canvas
    measure()
  }
  function updateChrome() {
    const total = slides.length
    prevBtn.disabled = total === 0 || state.active <= 0
    nextBtn.disabled = total === 0 || state.active >= total - 1
    pageInput.disabled = total === 0
    goBtn.disabled = total === 0
    grid.disabled = play.disabled = total === 0
    syncMode()
    pageInput.value = total ? String(state.active + 1) : ''
    pageTotal.textContent = total ? '/ ' + total + ' 页' : '/ 0 页'
    outlineButtons.forEach((btn, index) => {
      const active = index === state.active
      btn.classList.toggle('is-active', active)
      if (active) btn.setAttribute('aria-current', 'true')
      else btn.removeAttribute('aria-current')
    })
    const slide = slides[state.active]
    if (!slide) liveStatus.textContent = '此演示文稿没有幻灯片'
    else if (slide.error) liveStatus.textContent = '第 ' + (state.active + 1) + ' 页，共 ' + total + ' 页，无法读取'
    else liveStatus.textContent = '第 ' + (state.active + 1) + ' 页，共 ' + total + ' 页，' + slide.title
  }
  function goTo(index) {
    if (!slides.length) return
    const next = clamp(index, 0, slides.length - 1)
    const activeEl = document.activeElement
    state.active = next
    clearPageError()
    updateChrome()
    if (state.mode !== 'grid') renderActiveSlide()
    revealCurrent()
    const pagerDisabled = (activeEl === prevBtn && prevBtn.disabled) || (activeEl === nextBtn && nextBtn.disabled)
    if (outline.contains(activeEl) || pagerDisabled) {
      const target = state.mode === 'grid' || outline.contains(activeEl) ? outlineButtons[state.active] : stage
      target.focus({ preventScroll: true })
    }
  }
  function applyPageInput() {
    if (!slides.length) return
    const raw = pageInput.value.trim()
    const total = slides.length
    if (!/^\d{1,9}$/.test(raw)) {
      showPageError('请输入 1–' + total + ' 之间的页码。')
      return
    }
    const number = Number(raw)
    if (!Number.isSafeInteger(number) || number < 1 || number > total) {
      showPageError('请输入 1–' + total + ' 之间的页码。')
      return
    }
    clearPageError()
    state.mode = 'single'
    goTo(number - 1)
  }

  const narrow = matchMedia('(max-width: 640px)')
  function syncMode() {
    const showing = state.mode === 'show'
    const overview = state.mode === 'grid'
    const slide = slides[state.active]
    view.dataset.mode = state.mode
    bar.hidden = showing
    exit.hidden = !showing
    detail.hidden = overview
    notes.hidden = showing || !slide?.notes
    zoom.hidden = overview || !slide || !!slide.error
    grid.setAttribute('aria-pressed', String(overview))
    outlineToggle.disabled = overview || !slide
    outline.hidden = showing || !slide || (!overview && !(state.outlineOpen ?? !narrow.matches))
    outlineToggle.setAttribute('aria-expanded', String(!outline.hidden && !overview))
    scheduleMeasure()
  }
  function revealCurrent() {
    if (!outline.hidden) outlineButtons[state.active]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  function onWidthChange() {
    if (state.mode !== 'show') state.outlineOpen = null
    syncMode()
    revealCurrent()
  }
  narrow.addEventListener('change', onWidthChange)
  outlineToggle.onclick = () => {
    state.outlineOpen = outline.hidden
    syncMode()
    revealCurrent()
  }
  grid.onclick = () => {
    if (state.mode === 'grid') {
      state.mode = 'single'
      goTo(state.active)
      stage.focus({ preventScroll: true })
      return
    }
    state.mode = 'grid'
    goTo(state.active)
    outlineButtons[state.active].focus({ preventScroll: true })
  }
  function setZoom(value) {
    state.zoom = value
    measure()
    stage.scrollTo((stage.scrollWidth - stage.clientWidth) / 2, (stage.scrollHeight - stage.clientHeight) / 2)
  }
  function stepZoom(delta) {
    const current = state.zoom ?? Math.round(state.scale * 100)
    setZoom(clamp(current + delta, 10, 400))
  }
  minus.onclick = () => stepZoom(-10)
  plus.onclick = () => stepZoom(10)
  fit.onclick = () => setZoom(null)

  let hideExit
  function showExit() {
    clearTimeout(hideExit)
    exit.classList.remove('is-idle')
    hideExit = setTimeout(() => exit.classList.add('is-idle'), 2000)
  }
  function stopShow() {
    if (state.mode !== 'show') return
    state.mode = 'single'
    clearTimeout(hideExit)
    if (document.fullscreenElement === view) document.exitFullscreen().catch(() => stage.focus())
    syncMode()
    revealCurrent()
    play.focus({ preventScroll: true })
  }
  function onFullscreenChange() {
    if (!document.fullscreenElement) stopShow()
    else scheduleMeasure()
  }
  document.addEventListener('fullscreenchange', onFullscreenChange)
  play.onclick = async () => {
    state.mode = 'show'
    goTo(state.active)
    stage.focus({ preventScroll: true })
    showExit()
    // Opaque plugin frames cannot grant themselves fullscreen permission.
    if (document.fullscreenEnabled) {
      try {
        await view.requestFullscreen()
        return
      } catch {
        // The browser can also deny an individual request.
      }
    }
    if (state.mode === 'show') liveStatus.textContent = '正在当前面板演示，按 Esc 退出'
  }
  exit.onclick = stopShow
  view.onpointermove = () => { if (state.mode === 'show') showExit() }
  stage.onclick = () => {
    if (state.mode === 'show') {
      stage.focus({ preventScroll: true })
      if (state.active < slides.length - 1) goTo(state.active + 1)
    }
  }

  buildOutline()
  prevBtn.addEventListener('click', () => goTo(state.active - 1))
  nextBtn.addEventListener('click', () => goTo(state.active + 1))
  goBtn.addEventListener('click', applyPageInput)
  pageInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      applyPageInput()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      clearPageError()
      pageInput.value = slides.length ? String(state.active + 1) : ''
      event.stopPropagation()
    }
  })
  pageInput.addEventListener('input', () => { if (!pageError.hidden) clearPageError() })
  view.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Escape' && state.mode !== 'single') {
      event.preventDefault()
      if (state.mode === 'grid') grid.click()
      else stopShow()
      return
    }
    const target = event.target
    if (target && typeof target.tagName === 'string' &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    if (!slides.length) return
    let next = null
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') next = state.active - 1
    else if (event.key === 'ArrowRight' || event.key === 'PageDown' || (state.mode === 'show' && event.key === ' ')) next = state.active + 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = slides.length - 1
    if (next === null) return
    event.preventDefault()
    const clamped = clamp(next, 0, slides.length - 1)
    if (clamped !== state.active) goTo(clamped)
  })

  const observer = new ResizeObserver(scheduleMeasure)
  observer.observe(stage)
  updateChrome()
  renderActiveSlide()
  return () => {
    observer.disconnect()
    visibility.disconnect()
    thumbSize.disconnect()
    cancelAnimationFrame(measureFrame)
    clearTimeout(hideExit)
    narrow.removeEventListener('change', onWidthChange)
    document.removeEventListener('fullscreenchange', onFullscreenChange)
  }
}
