/**
 * Read-only XLSX text preview.
 *
 * Shows what the extractor actually recovers — sheet tabs, each row's worksheet
 * number and a table grid — and states on screen what it does not recover
 * (styles, merged ranges, number formats) so the surface never implies it looks
 * like Excel.
 */
import { MAX_PREVIEW_SHEETS, MAX_WORKBOOK_CELLS, readXlsxPreview, type PreviewSheet } from './spreadsheet-extract';
import { indexWorksheet } from './worksheet-index';
import './xlsx.css';

const ROWS_PER_BATCH = 64;

function renderSheet(sheet: PreviewSheet): HTMLElement {
  const section = document.createElement('section');
  section.className = 'xlsx-sheet';

  const caption = document.createElement('h2');
  caption.className = 'xlsx-sheet-name';
  caption.textContent = sheet.name || '(未命名工作表)';
  section.append(caption);

  if (sheet.rowCount === 0) {
    const empty = document.createElement('p');
    empty.className = 'xlsx-sheet-empty';
    empty.textContent = '此工作表没有可显示的单元格文本。';
    section.append(empty);
    return section;
  }

  const table = document.createElement('table');
  table.className = 'xlsx-table';

  const body = document.createElement('tbody');
  table.append(body);
  section.append(table);

  const rowLimit = sheet.visibleRows;
  let renderedRows = 0;
  const appendRows = () => {
    const batchEnd = Math.min(renderedRows + ROWS_PER_BATCH, rowLimit);
    const fragment = document.createDocumentFragment();
    for (const row of sheet.readRows(renderedRows, batchEnd)) {
      const tr = document.createElement('tr');
      const gutter = document.createElement('th');
      gutter.className = 'xlsx-row-number';
      gutter.scope = 'row';
      gutter.textContent = String(row.number);
      tr.append(gutter);
      for (let column = 0; column < sheet.columnCount; column += 1) {
        const td = document.createElement('td');
        td.textContent = row.cells[column] ?? '';
        tr.append(td);
      }
      fragment.append(tr);
    }
    body.append(fragment);
    renderedRows = batchEnd;
  };
  appendRows();

  if (renderedRows < rowLimit) {
    const marker = document.createElement('div');
    marker.setAttribute('aria-hidden', 'true');
    marker.style.height = '1px';
    section.append(marker);
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.unobserve(marker);
      appendRows();
      if (renderedRows < rowLimit) observer.observe(marker);
      else marker.remove();
    });
    observer.observe(marker);
  }

  if (rowLimit < sheet.rowCount) {
    const more = document.createElement('p');
    more.className = 'xlsx-sheet-truncated';
    more.textContent = `仅显示前 ${(rowLimit * sheet.columnCount).toLocaleString('zh-CN')} 个单元格；此工作表更大。`;
    table.before(more);
  }
  return section;
}

export async function mountXlsxPreview(stage: HTMLElement, bytes: ArrayBuffer): Promise<void> {
  const { sheets, truncated } = await readXlsxPreview(new Uint8Array(bytes), indexWorksheet);

  if (!sheets.length) {
    throw new Error('xlsx workbook contains no readable worksheet');
  }

  const deck = document.createElement('div');
  deck.className = 'xlsx-deck';

  const banner = document.createElement('p');
  banner.className = 'xlsx-banner';
  banner.textContent =
    '只读文本预览：仅提取单元格文本。不还原样式、合并单元格、列宽行高与数字格式（日期显示为原始序列值）。空白表示此处没有提取到文本。原文件不会被修改。';
  deck.append(banner);
  if (truncated) {
    const notice = document.createElement('p');
    notice.className = 'xlsx-sheet-truncated';
    notice.textContent = `工作簿预览最多显示 ${MAX_PREVIEW_SHEETS} 张表，共 ${MAX_WORKBOOK_CELLS.toLocaleString('zh-CN')} 个单元格。可用标题栏的默认应用打开完整文件。`;
    deck.append(notice);
  }

  deck.append(...sheets.map(renderSheet));

  stage.replaceChildren(deck);
  document.documentElement.dataset.previewFormat = 'xlsx';
}
