import { createHash } from 'node:crypto'
import { zipSync, strToU8 } from 'fflate'
import { mount } from '../../../scripts/tier1/browser.mjs'

const formats = {
  docx: ['word/document.xml', 'wordprocessingml.document'],
  pptx: ['ppt/presentation.xml', 'presentationml.presentation'],
  xlsx: ['xl/workbook.xml', 'spreadsheetml.sheet'],
}

export function sample(entries, extension) {
  const ext = extension.replace(/^\./, '')
  const [part, format] = formats[ext]
  const parts = {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/><Override PartName="/' +
      part +
      '" ContentType="application/vnd.openxmlformats-officedocument.' +
      format +
      '.main+xml"/></Types>',
    '_rels/.rels':
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="' +
      part +
      '"/></Relationships>',
    ...entries,
  }
  const bytes = Buffer.from(
    zipSync(
      Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v])),
    ),
  )
  return {
    name: '周报.' + ext,
    bytes: bytes.toString('base64'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

export async function withOffice(t, entries, extension, options = {}) {
  const file = options.file ?? sample(entries, extension)
  const { frame, page, requests, errors } = await mount(t, 'genoffice', { file, ...options })
  await frame.locator('#viewer[aria-busy="false"]').waitFor()
  t.after(() => {
    if (errors.length || requests.length) throw new Error(JSON.stringify({ errors, requests }))
  })
  return frame
}
