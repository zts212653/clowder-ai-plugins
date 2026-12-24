import { bridge } from '../../../scripts/tier1/bridge.js'
import { maxFile } from './zip.js'
import { readPackage } from './package.js'
import { renderDocx } from './docx.js'
import { renderPptx } from './pptx.js'
import { renderXlsx } from './xlsx.js'

const request = bridge('readScopedContext', 'openWork')
const app = document.querySelector('#app')
const header = document.createElement('header')
const title = document.createElement('strong')
const status = document.createElement('span')
const viewer = document.createElement('main')
const retry = document.createElement('button')
title.textContent = 'GenOffice'
status.setAttribute('role', 'status')
header.className = 'office-header'
viewer.id = 'viewer'
retry.className = 'btn subtle'
retry.textContent = '重新读取'
retry.onclick = openDocument
header.append(title, status)
app.append(header, viewer)

async function digest(bytes) {
  if (!crypto.subtle) throw new Error('需要在安全的宿主环境中校验文档。')
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
}

function exporter(original) {
  let busy = false
  return async (bytes) => {
    if (busy) throw new Error('正在等待宿主确认。')
    busy = true
    try {
      if (!(bytes instanceof Uint8Array) || bytes.length > maxFile || (await digest(bytes)) === original)
        throw new Error('尚无可导出的修订。')
      status.textContent = '等待确认'
      // Revalidate the *source* grant before offering the new object. Only
      // the host can authorize publishing or select the destination in /works.
      const { file } = await request('readScopedContext')
      if (
        file?.sha256 !== original ||
        !(file.bytes instanceof ArrayBuffer) ||
        file.bytes.byteLength > maxFile ||
        (await digest(file.bytes)) !== original
      )
        throw new Error('原件已变化，请重新打开文档。')
      const receipt = await request('openWork', { sha256: original, bytes: bytes.slice().buffer })
      if (typeof receipt?.workId !== 'string' || !receipt.workId.trim())
        throw new Error('没有收到作品编号，请先在作品中确认结果。')
      status.textContent = '修订副本已存入作品'
    } catch (error) {
      status.textContent = '未确认入库'
      throw error
    } finally {
      busy = false
    }
  }
}

let disposePreview
async function openDocument() {
  disposePreview?.()
  disposePreview = undefined
  header.hidden = false
  viewer.removeAttribute('aria-label')
  viewer.replaceChildren()
  status.textContent = '正在读取…'
  viewer.setAttribute('aria-busy', 'true')
  try {
    const { file } = await request('readScopedContext')
    if (
      !file ||
      typeof file.name !== 'string' ||
      !(file.bytes instanceof ArrayBuffer) ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    )
      throw new Error('未获得只读文件授权，请从工作台打开文件。')
    if (file.bytes.byteLength > maxFile) throw new Error('文件超过 32 MiB，请拆分后再试。')
    if ((await digest(file.bytes)) !== file.sha256) throw new Error('文件摘要不一致，请重新打开原件。')
    const ext = file.name.toLowerCase().match(/\.(docx|pptx|xlsx)$/)?.[1]
    if (!ext) throw new Error('只支持 DOCX、PPTX 和 XLSX。')
    title.title = title.textContent = file.name
    const pkg = await readPackage(new Uint8Array(file.bytes))
    const render = { docx: renderDocx, pptx: renderPptx, xlsx: renderXlsx }[ext]
    disposePreview = render(pkg, viewer, ext === 'docx' ? exporter(file.sha256) : undefined)
    if (ext === 'pptx') {
      // The host already shows the file name above the preview.
      header.hidden = true
      viewer.setAttribute('aria-label', file.name + '（只读）')
    }
    status.textContent = ext === 'docx' ? '仅导出副本' : '只读'
    viewer.dataset.format = ext
  } catch (e) {
    const error = document.createElement('div')
    error.className = 'office-error'
    error.setAttribute('role', 'alert')
    error.textContent = /[\u4e00-\u9fff]/.test(e.message)
      ? e.message
      : '无法读取文档，请检查文件格式和完整性。'
    error.append(retry)
    viewer.replaceChildren(error)
    status.textContent = '读取失败'
  } finally {
    viewer.setAttribute('aria-busy', 'false')
  }
}
openDocument()
