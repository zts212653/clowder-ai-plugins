// WordprocessingML style, numbering and comment model helpers.

export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
export const XML_NS = 'http://www.w3.org/XML/1998/namespace'

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export function attr(el, name) {
  if (!el || !el.attributes) return null
  for (const item of el.attributes) if (item.localName === name) return item.value
  return null
}

export function elementChildren(el) {
  if (!el) return []
  return Array.from(el.children || [])
}

export function childNamed(el, name) {
  for (const child of elementChildren(el)) if (child.localName === name) return child
  return null
}

export function childrenNamed(el, name) {
  return elementChildren(el).filter(child => child.localName === name)
}

export function descendantsNamed(el, name) {
  if (!el) return []
  const result = []
  const stack = [el]
  while (stack.length) {
    const node = stack.pop()
    for (const child of elementChildren(node)) {
      if (child.localName === name) result.push(child)
      stack.push(child)
    }
  }
  return result
}

export function isOn(el) {
  if (!el) return false
  const value = attr(el, 'val')
  return value == null || !/^(0|false|off|none)$/i.test(value)
}

export function intAttr(el, name, fallback, min = -Infinity, max = Infinity) {
  const raw = attr(el, name)
  if (raw == null || !/^-?\d+$/.test(raw.trim())) return fallback
  const value = Number.parseInt(raw, 10)
  return clamp(value, min, max)
}

const HEX = /^[0-9a-f]{6}$/i

export function normalizeHex(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/^#/, '')
  if (HEX.test(raw)) return '#' + raw.toLowerCase()
  if (/^[0-9a-f]{3}$/i.test(raw)) return '#' + raw.split('').map(c => c + c).join('').toLowerCase()
  return null
}

export function luminance(hex) {
  const clean = normalizeHex(hex)
  if (!clean) return 0
  const channels = [1, 3, 5].map(index => {
    const value = Number.parseInt(clean.slice(index, index + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

const HIGHLIGHTS = {
  yellow: 'yellow', green: 'green', cyan: 'cyan', magenta: 'magenta', blue: 'blue',
  red: 'red', darkBlue: 'darkblue', darkCyan: 'darkcyan', darkGreen: 'darkgreen',
  darkMagenta: 'darkmagenta', darkRed: 'darkred', darkYellow: 'olive',
  darkGray: 'darkgray', lightGray: 'lightgray', black: 'black', white: 'white',
}

function parseFloatAttr(el, name) {
  const raw = attr(el, name)
  if (raw == null || !/^-?\d+(\.\d+)?$/.test(raw.trim())) return undefined
  return Number(raw)
}

function parseIntAttr(el, name, min, max) {
  const value = parseFloatAttr(el, name)
  if (value === undefined) return undefined
  return clamp(Math.round(value), min, max)
}

export function parseTheme(themeDoc) {
  const result = {
    majorLatin: '', minorLatin: '', majorEast: '', minorEast: '',
    colors: new Map(),
  }
  if (!themeDoc) return result
  const root = themeDoc.documentElement
  const scheme = descendantsNamed(root, 'clrScheme')[0]
  for (const child of elementChildren(scheme)) {
    const color = elementChildren(child)[0]
    if (!color) continue
    const hex = normalizeHex(attr(color, 'val')) || normalizeHex(attr(color, 'lastClr'))
    if (hex) result.colors.set(child.localName, hex)
  }
  const fontScheme = descendantsNamed(root, 'fontScheme')[0]
  if (fontScheme) {
    for (const group of elementChildren(fontScheme)) {
      const major = group.localName === 'majorFont'
      const minor = group.localName === 'minorFont'
      if (!major && !minor) continue
      for (const font of elementChildren(group)) {
        const typeface = attr(font, 'typeface') || ''
        if (font.localName === 'latin') {
          if (major) result.majorLatin = typeface
          if (minor) result.minorLatin = typeface
        } else if (font.localName === 'ea') {
          if (major) result.majorEast = typeface
          if (minor) result.minorEast = typeface
        }
      }
    }
  }
  return result
}

export function extractRPr(rPr) {
  const props = {}
  if (!rPr) return props
  for (const child of elementChildren(rPr)) {
    switch (child.localName) {
      case 'rFonts': {
        const fonts = {}
        for (const key of ['ascii', 'hAnsi', 'eastAsia', 'cs', 'asciiTheme', 'hAnsiTheme', 'eastAsiaTheme', 'cstheme']) {
          const value = attr(child, key)
          if (value) fonts[key] = value
        }
        props.rFonts = fonts
        break
      }
      case 'b': props.b = isOn(child); break
      case 'bCs': props.bCs = isOn(child); break
      case 'i': props.i = isOn(child); break
      case 'iCs': props.iCs = isOn(child); break
      case 'caps': props.caps = isOn(child); break
      case 'smallCaps': props.smallCaps = isOn(child); break
      case 'strike': props.strike = isOn(child); break
      case 'dstrike': props.dstrike = isOn(child); break
      case 'vanish': props.vanish = isOn(child); break
      case 'u': props.u = attr(child, 'val') || 'single'; break
      case 'color':
        props.color = {
          val: attr(child, 'val') || '', themeColor: attr(child, 'themeColor') || '',
          themeTint: attr(child, 'themeTint') || '', themeShade: attr(child, 'themeShade') || '',
        }
        break
      case 'sz': {
        const value = parseIntAttr(child, 'val', 2, 400)
        if (value !== undefined) props.sz = value
        break
      }
      case 'highlight': props.highlight = attr(child, 'val') || ''; break
      case 'shd': props.shd = { val: attr(child, 'val') || '', fill: attr(child, 'fill') || '' }; break
      case 'vertAlign': props.vertAlign = attr(child, 'val') || ''; break
      case 'spacing': {
        const value = parseIntAttr(child, 'val', -120, 600)
        if (value !== undefined) props.charSpacing = value
        break
      }
      default: break
    }
  }
  return props
}

function mergeFonts(base, next) {
  const merged = { ...(base || {}) }
  for (const [plain, themed] of [['ascii', 'asciiTheme'], ['hAnsi', 'hAnsiTheme'], ['eastAsia', 'eastAsiaTheme'], ['cs', 'cstheme']]) {
    if (next[plain] !== undefined || next[themed] !== undefined) {
      delete merged[plain]
      delete merged[themed]
    }
  }
  for (const [key, value] of Object.entries(next)) if (value) merged[key] = value
  return merged
}

export function mergeRunProps(...sources) {
  const result = {}
  for (const source of sources) {
    if (!source) continue
    for (const [key, value] of Object.entries(source)) {
      if (key === 'rFonts') result.rFonts = mergeFonts(result.rFonts, value)
      else if (key === 'color' || key === 'shd') result[key] = { ...value }
      else result[key] = value
    }
  }
  return result
}

function resolveThemeFont(token, theme) {
  if (!token) return ''
  const major = /^major/i.test(token)
  const minor = /^minor/i.test(token)
  if (!major && !minor) return ''
  const east = /eastasia/i.test(token)
  if (major) return east ? (theme.majorEast || '') : (theme.majorLatin || '')
  return east ? (theme.minorEast || '') : (theme.minorLatin || '')
}

function resolveRunFonts(fonts, theme) {
  if (!fonts) return []
  const names = []
  const add = name => {
    const clean = String(name || '').replace(/["'\\;\u0000-\u001f]/g, '').trim().slice(0, 80)
    if (clean && !names.includes(clean)) names.push(clean)
  }
  add(fonts.ascii || resolveThemeFont(fonts.asciiTheme, theme))
  add(fonts.hAnsi || resolveThemeFont(fonts.hAnsiTheme, theme))
  add(fonts.eastAsia || resolveThemeFont(fonts.eastAsiaTheme, theme))
  add(fonts.cs || resolveThemeFont(fonts.cstheme, theme))
  return names
}

export function resolveColor(color, theme) {
  if (!color) return null
  const literal = normalizeHex(color.val)
  if (literal) return literal
  if (color.val && /^auto$/i.test(color.val) && !color.themeColor) return null
  if (color.themeColor) {
    const map = {
      dark1: 'dk1', light1: 'lt1', dark2: 'dk2', light2: 'lt2',
      text1: 'dk1', background1: 'lt1', text2: 'dk2', background2: 'lt2',
      hyperlink: 'hlink', followedHyperlink: 'folHlink',
    }
    const key = map[color.themeColor] || color.themeColor
    return theme.colors.get(key) || null
  }
  return null
}

const UNDERLINE_STYLE = {
  double: 'double', thick: 'double', dotted: 'dotted', dottedHeavy: 'dotted',
  dash: 'dashed', dashedHeavy: 'dashed', dotDash: 'dashed', dotDotDash: 'dashed',
  wave: 'wavy', wavyHeavy: 'wavy', wavyDouble: 'wavy', words: 'solid', single: 'solid',
}

export function runPropsToCss(props, theme) {
  const css = {}
  let docColor = null
  if (props.b === true) css.fontWeight = '700'
  else if (props.b === false) css.fontWeight = '400'
  if (props.i === true) css.fontStyle = 'italic'
  else if (props.i === false) css.fontStyle = 'normal'

  const lines = []
  let underlineStyle = 'solid'
  if (props.u && props.u !== 'none') {
    lines.push('underline')
    underlineStyle = UNDERLINE_STYLE[props.u] || 'solid'
  }
  if (props.strike || props.dstrike) lines.push('line-through')
  if (lines.length) {
    css.textDecorationLine = lines.join(' ')
    if (underlineStyle !== 'solid') css.textDecorationStyle = underlineStyle
  }

  if (props.caps) css.textTransform = 'uppercase'
  if (props.smallCaps) css.fontVariant = 'small-caps'

  const fonts = resolveRunFonts(props.rFonts, theme)
  if (fonts.length) css.fontFamily = fonts.map(name => `"${name}"`).join(', ') + ', var(--font-body)'

  if (props.sz !== undefined) {
    let px = clamp(props.sz * (96 / 72) / 2, 4, 200)
    if (props.vertAlign === 'superscript' || props.vertAlign === 'subscript') px *= 0.72
    css.fontSize = `${Number(px.toFixed(2))}px`
  } else if (props.vertAlign === 'superscript' || props.vertAlign === 'subscript') {
    css.fontSize = '0.75em'
  }
  if (props.vertAlign === 'superscript') css.verticalAlign = 'super'
  else if (props.vertAlign === 'subscript') css.verticalAlign = 'sub'

  const color = resolveColor(props.color, theme)
  if (color && luminance(color) >= 0.045) docColor = color
  else if (color && props.shd && normalizeHex(props.shd.fill)) docColor = color

  const highlight = HIGHLIGHTS[props.highlight]
  if (highlight) css.backgroundColor = highlight
  else if (props.shd) {
    const fill = normalizeHex(props.shd.fill)
    if (fill) css.backgroundColor = fill
  }
  if (props.charSpacing !== undefined) {
    css.letterSpacing = `${Number(clamp(props.charSpacing / 15, -2, 8).toFixed(2))}px`
  }
  if (props.vanish) css.display = 'none'
  return { css, docColor }
}

export function extractBorders(container) {
  const result = {}
  if (!container) return result
  for (const side of elementChildren(container)) {
    if (!['top', 'left', 'bottom', 'right', 'insideH', 'insideV', 'start', 'end'].includes(side.localName)) continue
    const val = attr(side, 'val') || 'single'
    const key = side.localName === 'start' ? 'left' : side.localName === 'end' ? 'right' : side.localName
    result[key] = {
      val,
      sz: parseIntAttr(side, 'sz', 0, 96) ?? 4,
      color: normalizeHex(attr(side, 'color')) || normalizeHex(attr(side, 'themeColor')) || null,
      space: parseIntAttr(side, 'space', 0, 31) ?? 0,
    }
  }
  return result
}

export function borderToCss(border, fallback = 'var(--hairline)') {
  if (!border) return fallback
  if (/^(none|nil)$/i.test(border.val)) return 'none'
  const style = {
    single: 'solid', thick: 'solid', double: 'double', dotted: 'dotted',
    dashed: 'dashed', dashSmallGap: 'dashed', dotDash: 'dashed', dotDotDash: 'dashed',
    triple: 'double', wave: 'solid', doubleWave: 'double', inset: 'inset', outset: 'outset',
  }[border.val] || 'solid'
  const width = clamp(border.sz / 6, 1, 12)
  let color = border.color
  if (!color) color = 'var(--ink-2)'
  else if (luminance(color) < 0.06) color = 'var(--ink-2)'
  return `${Number(width.toFixed(2))}px ${style} ${color}`
}

export function formatTwips(value) {
  return value / 15
}

export function extractPPr(pPr) {
  const props = {}
  if (!pPr) return props
  for (const child of elementChildren(pPr)) {
    switch (child.localName) {
      case 'pStyle': props.pStyle = attr(child, 'val') || ''; break
      case 'jc': props.jc = attr(child, 'val') || ''; break
      case 'ind': {
        const ind = {}
        for (const key of ['left', 'right', 'start', 'end', 'firstLine', 'hanging']) {
          const value = parseIntAttr(child, key, -12000, 12000)
          if (value !== undefined) ind[key] = value
        }
        props.ind = ind
        break
      }
      case 'spacing': {
        const spacing = {}
        for (const key of ['before', 'after', 'line']) {
          const value = parseIntAttr(child, key, 0, 12000)
          if (value !== undefined) spacing[key] = value
        }
        const rule = attr(child, 'lineRule')
        if (rule) spacing.lineRule = rule
        props.spacing = spacing
        break
      }
      case 'numPr': {
        const numPr = {}
        const ilvl = childNamed(child, 'ilvl')
        const numId = childNamed(child, 'numId')
        if (ilvl) numPr.ilvl = intAttr(ilvl, 'val', 0, 0, 8)
        if (numId) numPr.numId = intAttr(numId, 'val', 0, 0, 1000000)
        props.numPr = numPr
        break
      }
      case 'keepNext': props.keepNext = isOn(child); break
      case 'keepLines': props.keepLines = isOn(child); break
      case 'pageBreakBefore': props.pageBreakBefore = isOn(child); break
      case 'outlineLvl': {
        const value = parseIntAttr(child, 'val', 0, 8)
        if (value !== undefined) props.outlineLvl = value
        break
      }
      case 'pBdr': props.pBdr = extractBorders(child); break
      case 'shd': props.shd = { val: attr(child, 'val') || '', fill: attr(child, 'fill') || '' }; break
      default: break
    }
  }
  return props
}

export function mergePPr(...sources) {
  const result = {}
  for (const source of sources) {
    if (!source) continue
    for (const [key, value] of Object.entries(source)) {
      if (key === 'ind' || key === 'spacing' || key === 'numPr') {
        result[key] = { ...(result[key] || {}), ...value }
      } else if (key === 'pBdr') {
        result.pBdr = { ...(result.pBdr || {}), ...value }
      } else if (key === 'shd') {
        result.shd = { ...value }
      } else result[key] = value
    }
  }
  return result
}

export function extractCellMar(container) {
  const result = {}
  if (!container) return result
  for (const child of elementChildren(container)) {
    if (!['top', 'left', 'bottom', 'right', 'start', 'end'].includes(child.localName)) continue
    const key = child.localName === 'start' ? 'left' : child.localName === 'end' ? 'right' : child.localName
    const width = parseIntAttr(child, 'w', 0, 6000)
    if (width !== undefined) result[key] = width
  }
  return result
}

export function extractTableProps(tblPr) {
  const props = {}
  if (!tblPr) return props
  for (const child of elementChildren(tblPr)) {
    switch (child.localName) {
      case 'tblStyle': props.tblStyle = attr(child, 'val') || ''; break
      case 'tblW': props.width = { type: attr(child, 'type') || 'auto', w: intAttr(child, 'w', 0, 0, 100000) }; break
      case 'jc': props.jc = attr(child, 'val') || ''; break
      case 'tblInd': props.ind = parseIntAttr(child, 'w', -6000, 6000) ?? 0; break
      case 'tblBorders': props.borders = extractBorders(child); break
      case 'tblCellMar': props.cellMar = extractCellMar(child); break
      case 'tblLayout': props.layout = attr(child, 'type') || ''; break
      case 'tblShd': props.shd = { fill: attr(child, 'fill') || '' }; break
      default: break
    }
  }
  return props
}

export function extractCellProps(tcPr) {
  const props = {}
  if (!tcPr) return props
  for (const child of elementChildren(tcPr)) {
    switch (child.localName) {
      case 'tcW': props.width = { type: attr(child, 'type') || 'auto', w: intAttr(child, 'w', 0, 0, 100000) }; break
      case 'gridSpan': props.gridSpan = intAttr(child, 'val', 1, 1, 64); break
      case 'vMerge': props.vMerge = attr(child, 'val') === 'restart' ? 'restart' : 'continue'; break
      case 'hMerge': props.hMerge = attr(child, 'val') === 'restart' ? 'restart' : 'continue'; break
      case 'tcBorders': props.borders = extractBorders(child); break
      case 'tcMar': props.margins = extractCellMar(child); break
      case 'shd': props.shd = { val: attr(child, 'val') || '', fill: attr(child, 'fill') || '' }; break
      case 'vAlign': props.vAlign = attr(child, 'val') || ''; break
      default: break
    }
  }
  return props
}

function mergeCondition(base, extra) {
  if (!extra) return base
  const result = { ...base }
  if (extra.borders) result.borders = { ...(result.borders || {}), ...extra.borders }
  if (extra.margins) result.margins = { ...(result.margins || {}), ...extra.margins }
  if (extra.shd) result.shd = { ...extra.shd }
  for (const key of ['width', 'gridSpan', 'vMerge', 'hMerge', 'vAlign']) {
    if (extra[key] !== undefined) result[key] = extra[key]
  }
  return result
}

function parseStyle(el) {
  const style = {
    id: attr(el, 'styleId') || '', type: attr(el, 'type') || '', name: '',
    basedOn: '', isDefault: /^(1|true)$/i.test(attr(el, 'default') || ''),
    pPr: null, rPr: null, tbl: null, conditions: new Map(),
  }
  for (const child of elementChildren(el)) {
    switch (child.localName) {
      case 'name': style.name = attr(child, 'val') || ''; break
      case 'basedOn': style.basedOn = attr(child, 'val') || ''; break
      case 'pPr': style.pPr = extractPPr(child); break
      case 'rPr': style.rPr = extractRPr(child); break
      case 'tblPr': style.tbl = parseTableStyleBlock(child); break
      case 'tcPr': style.tcPr = extractCellProps(child); break
      case 'tblStylePr': {
        const type = attr(child, 'type') || ''
        if (!type) break
        const pPr = extractPPr(childNamed(child, 'pPr'))
        const rPr = extractRPr(childNamed(child, 'rPr'))
        const tcPr = extractCellProps(childNamed(child, 'tcPr'))
        style.conditions.set(type, { pPr, rPr, tcPr })
        break
      }
      default: break
    }
  }
  return style
}

function parseTableStyleBlock(tblPr) {
  return extractTableProps(tblPr)
}

export function createStyleBook(stylesDoc, theme) {
  const defaults = { pPr: {}, rPr: {} }
  const styles = new Map()
  let defaultParaId = ''
  let baseRPrEl = null
  if (stylesDoc) {
    const root = stylesDoc.documentElement
    for (const child of elementChildren(root)) {
      if (child.localName === 'docDefaults') {
        const rPrDefault = childNamed(child, 'rPrDefault')
        const pPrDefault = childNamed(child, 'pPrDefault')
        const rPrEl = rPrDefault ? childNamed(rPrDefault, 'rPr') : null
        const pPrEl = pPrDefault ? childNamed(pPrDefault, 'pPr') : null
        if (rPrEl) {
          baseRPrEl = rPrEl
          defaults.rPr = extractRPr(rPrEl)
        }
        if (pPrEl) defaults.pPr = extractPPr(pPrEl)
      } else if (child.localName === 'style') {
        const style = parseStyle(child)
        if (!style.id) continue
        styles.set(style.id, style)
        if (style.type === 'paragraph' && style.isDefault) defaultParaId = style.id
      }
    }
  }

  const chains = new Map()
  function chain(id) {
    if (!id || !styles.has(id)) return []
    if (chains.has(id)) return chains.get(id)
    const result = []
    const seen = new Set()
    let current = id
    while (current && styles.has(current) && !seen.has(current)) {
      if (result.length >= 64) throw new Error('段落样式继承层级过深。')
      seen.add(current)
      const style = styles.get(current)
      result.unshift(style)
      current = style.basedOn
    }
    chains.set(id, result)
    return result
  }

  function resolvePPr(pStyleId, directPPr) {
    const known = pStyleId && styles.has(pStyleId)
    const id = known ? pStyleId : defaultParaId
    const parts = chain(id)
    const pPr = mergePPr(defaults.pPr, ...parts.map(item => item.pPr), directPPr ? extractPPr(directPPr) : null)
    const last = parts[parts.length - 1]
    return {
      props: pPr,
      styleId: known ? pStyleId : defaultParaId,
      styleName: last ? last.name : '',
      chain: parts,
    }
  }

  function resolveRPr(pStyleId, rStyleId, directRPr, extraRPr) {
    const known = pStyleId && styles.has(pStyleId)
    const id = known ? pStyleId : defaultParaId
    const parts = chain(id)
    let props = mergeRunProps(defaults.rPr)
    for (const part of parts) props = mergeRunProps(props, part.rPr)
    if (rStyleId && styles.has(rStyleId)) {
      for (const part of chain(rStyleId)) props = mergeRunProps(props, part.rPr)
    }
    if (extraRPr) props = mergeRunProps(props, extraRPr)
    if (directRPr) props = mergeRunProps(props, extractRPr(directRPr))
    return props
  }

  function resolveTable(tblStyleId) {
    const result = { tbl: {}, tc: {}, conditions: new Map(), chain: [] }
    if (!tblStyleId || !styles.has(tblStyleId)) return result
    const parts = chain(tblStyleId)
    result.chain = parts
    for (const part of parts) {
      if (part.tbl) {
        result.tbl = { ...result.tbl, ...part.tbl }
        if (part.tbl.borders) result.tbl.borders = { ...(result.tbl.borders || {}), ...part.tbl.borders }
        if (part.tbl.cellMar) result.tbl.cellMar = { ...(result.tbl.cellMar || {}), ...part.tbl.cellMar }
      }
      if (part.tcPr) result.tc = mergeCondition(result.tc, part.tcPr)
      for (const [type, cond] of part.conditions) {
        const existing = result.conditions.get(type) || { pPr: {}, rPr: {}, tcPr: {} }
        const merged = {
          pPr: mergePPr(existing.pPr, cond.pPr),
          rPr: mergeRunProps(existing.rPr, cond.rPr),
          tcPr: mergeCondition(existing.tcPr || {}, cond.tcPr || {}),
        }
        result.conditions.set(type, merged)
      }
    }
    return result
  }

  return {
    theme,
    defaults,
    baseRPrEl,
    resolvePPr,
    resolveRPr,
    resolveTable,
    defaultParaId,
  }
}

const EN_ORDINAL = n => {
  const mod100 = n % 100
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`
}

function toRoman(n, upper) {
  if (!Number.isInteger(n) || n <= 0 || n >= 4000) return String(n)
  const pairs = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
  let value = n
  let out = ''
  for (const [amount, glyph] of pairs) {
    while (value >= amount) {
      out += glyph
      value -= amount
    }
  }
  return upper ? out.toUpperCase() : out
}

function toLetters(n, upper) {
  if (!Number.isInteger(n) || n <= 0) return String(n)
  let value = n
  let out = ''
  while (value > 0) {
    value -= 1
    out = String.fromCharCode(97 + (value % 26)) + out
    value = Math.floor(value / 26)
  }
  return upper ? out.toUpperCase() : out
}

export function formatNumber(n, fmt, isLgl) {
  const format = isLgl ? 'decimal' : fmt
  switch (format) {
    case 'decimal': return String(n)
    case 'decimalZero': return n < 10 ? `0${n}` : String(n)
    case 'lowerLetter': return toLetters(n, false)
    case 'upperLetter': return toLetters(n, true)
    case 'lowerRoman': return toRoman(n, false)
    case 'upperRoman': return toRoman(n, true)
    case 'ordinal': return EN_ORDINAL(n)
    case 'none': return ''
    default: return String(n)
  }
}

function parseLevel(el) {
  const level = {
    ilvl: 0,
    start: 1,
    numFmt: 'decimal',
    lvlText: '',
    jc: 'left',
    suff: 'tab',
    isLgl: false,
    pPr: {},
    rPr: {},
  }
  for (const child of elementChildren(el)) {
    switch (child.localName) {
      case 'start': level.start = intAttr(child, 'val', 1, -1000, 100000); break
      case 'numFmt': level.numFmt = attr(child, 'val') || 'decimal'; break
      case 'lvlText': level.lvlText = attr(child, 'val') || ''; break
      case 'lvlJc': level.jc = attr(child, 'val') || 'left'; break
      case 'suff': level.suff = attr(child, 'val') || 'tab'; break
      case 'isLgl': level.isLgl = isOn(child); break
      case 'pPr': level.pPr = extractPPr(child); break
      case 'rPr': level.rPr = extractRPr(child); break
      default: break
    }
  }
  return level
}

function parseAbstractNum(el) {
  const abstract = { levels: new Map(), id: attr(el, 'abstractNumId') || '' }
  for (const child of elementChildren(el)) {
    if (child.localName !== 'lvl') continue
    const ilvl = clamp(intAttr(child, 'ilvl', 0, 0, 8), 0, 8)
    abstract.levels.set(ilvl, parseLevel(child))
  }
  return abstract
}

function parseNum(el) {
  const num = { id: attr(el, 'numId') || '', abstractId: '', overrides: new Map() }
  for (const child of elementChildren(el)) {
    if (child.localName === 'abstractNumId') num.abstractId = attr(child, 'val') || ''
    else if (child.localName === 'lvlOverride') {
      const ilvl = clamp(intAttr(child, 'ilvl', 0, 0, 8), 0, 8)
      const override = {}
      const start = childNamed(child, 'startOverride')
      if (start) override.start = intAttr(start, 'val', 1, -1000, 100000)
      const lvl = childNamed(child, 'lvl')
      if (lvl) override.level = parseLevel(lvl)
      num.overrides.set(ilvl, override)
    }
  }
  return num
}

export function createNumbering(numberingDoc) {
  const abstracts = new Map()
  const nums = new Map()
  if (numberingDoc) {
    const root = numberingDoc.documentElement
    for (const child of elementChildren(root)) {
      if (child.localName === 'abstractNum') {
        const abstract = parseAbstractNum(child)
        if (abstract.id !== '') abstracts.set(abstract.id, abstract)
      } else if (child.localName === 'num') {
        const num = parseNum(child)
        if (num.id !== '') nums.set(num.id, num)
      }
    }
  }

  const BULLETS = ['•', '◦', '▪', '–']
  function bulletFor(level) {
    const raw = Array.from(level.lvlText || '')
    const first = raw[0] || ''
    const code = first.codePointAt(0) || 0
    if (!first || code >= 0xE000 || code <= 0x1F || code === 0x7F) return BULLETS[clamp(level.ilvl, 0, 3)] || '•'
    const symbols = { o: '◦', n: '▪', l: '•', q: '▪', u: '♦', v: '♦', ü: '✓' }
    if (raw.length === 1 && symbols[first]) return symbols[first]
    const cleaned = raw.filter(ch => ch.codePointAt(0) >= 0x20 && ch.codePointAt(0) < 0xE000).join('')
    return cleaned.slice(0, 4) || BULLETS[clamp(level.ilvl, 0, 3)] || '•'
  }

  function createCursor() {
    const counters = new Map()
    function getLevel(numId, ilvl) {
      const num = nums.get(String(numId))
      if (!num) return null
      const abstract = abstracts.get(num.abstractId)
      if (!abstract) return null
      const override = num.overrides.get(ilvl)
      const base = override?.level || abstract.levels.get(ilvl)
      if (!base) return null
      const level = { ...base, pPr: base.pPr, rPr: base.rPr }
      if (override?.start !== undefined) level.start = override.start
      level.ilvl = ilvl
      return { level, abstract, num }
    }

    function resolve(numId, ilvl) {
      const found = getLevel(numId, ilvl)
      if (!found) return null
      const { level, abstract } = found
      const key = String(numId)
      if (!counters.has(key)) counters.set(key, [])
      const list = counters.get(key)
      for (let deeper = ilvl + 1; deeper < 9; deeper++) list[deeper] = undefined
      let marker = ''
      if (level.numFmt === 'bullet') {
        marker = bulletFor(level)
      } else {
        if (list[ilvl] === undefined) list[ilvl] = level.start - 1
        list[ilvl] += 1
        const template = level.lvlText || `%${ilvl + 1}.`
        marker = template.replace(/%([1-9])/g, (_, digit) => {
          const target = Number(digit) - 1
          const targetFound = getLevel(numId, target)
          if (!targetFound) return ''
          const targetLevel = targetFound.level
          const targetList = counters.get(key) || []
          const value = targetList[target] !== undefined ? targetList[target] : targetLevel.start
          return formatNumber(value, targetLevel.numFmt, targetLevel.isLgl || level.isLgl)
        })
      }
      const markerCss = runPropsToCss(level.rPr || {}, { colors: new Map() })
      return {
        marker: marker.slice(0, 40),
        levelPPr: level.pPr || {},
        markerCss: markerCss.css,
        markerDocColor: markerCss.docColor,
        suff: level.suff,
        jc: level.jc,
      }
    }
    return { resolve }
  }

  return { createCursor }
}

export function parseComments(commentsDoc) {
  const list = []
  const map = new Map()
  if (!commentsDoc) return { list, map }
  const root = commentsDoc.documentElement
  for (const child of elementChildren(root)) {
    if (child.localName !== 'comment') continue
    const id = attr(child, 'id')
    if (id == null || map.has(String(id))) continue
    const item = {
      id: String(id),
      author: attr(child, 'author') || '未知作者',
      initials: attr(child, 'initials') || '',
      date: attr(child, 'date') || '',
      element: child,
    }
    list.push(item)
    map.set(item.id, item)
  }
  return { list, map }
}

export function safeDate(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 40)
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(date)
  } catch {
    return String(value).slice(0, 40)
  }
}
