import { SaxesParser } from 'saxes';
import { columnIndex, declaredRowNumber, MAX_RENDERED_CELLS, type WorksheetIndex } from './spreadsheet-extract';

const XML_CHUNK_LENGTH = 64 * 1024;

export function indexWorksheet(xml: string): WorksheetIndex | undefined {
  const sax = new SaxesParser({ xmlns: false });
  const rows: { start: number; end: number; number: number }[] = [];
  let indexable = true;
  let isWorksheet = false;
  let inSheetData = false;
  let seenSheetData = false;
  let inRow = false;
  let depth = 0;
  let tagStart = 0;
  let rowStart = 0;
  let rowNumber: string | undefined;
  let firstAddress: string | undefined;
  let previous = 0;
  let rowWidth = 0;
  let column = -1;
  let nextColumn = 0;
  let valueDepth = 0;
  let rowCount = 0;
  let columnCount = 0;
  let nextEntity = xml.indexOf('&');

  sax.on('error', () => { indexable = false; });
  sax.on('doctype', () => { indexable = false; });
  sax.on('opentagstart', (tag) => {
    if ((depth === 2 && inSheetData && tag.name === 'row') || (depth === 3 && inRow && tag.name === 'c')) {
      tagStart = xml.lastIndexOf('<', sax.position - 1);
    }
  });
  sax.on('opentag', (tag) => {
    depth += 1;
    if (depth === 1) isWorksheet = tag.name === 'worksheet';
    if (depth === 2 && isWorksheet && tag.name === 'sheetData') {
      if (seenSheetData) indexable = false;
      inSheetData = seenSheetData = true;
    }
    if (inRow && column >= 0 && ((depth === 5 && tag.name === 'v') || (depth >= 6 && tag.name === 't'))) {
      valueDepth = depth;
    }
    if (!((depth === 3 && inSheetData && tag.name === 'row') || (depth === 4 && inRow && tag.name === 'c'))) return;

    // The two XML implementations can decode attribute entities differently.
    // For a worksheet using them in row or cell tags, keep the existing decoder.
    while (nextEntity !== -1 && nextEntity < tagStart) nextEntity = xml.indexOf('&', nextEntity + 1);
    if (tag.attributes.r !== undefined && nextEntity !== -1 && nextEntity < sax.position) indexable = false;
    const address = tag.attributes.r?.trim();
    if (depth === 3) {
      inRow = true;
      rowStart = tagStart;
      rowNumber = address;
      firstAddress = undefined;
      rowWidth = 0;
      nextColumn = 0;
    } else {
      if (address && !firstAddress) firstAddress = address;
      column = address ? columnIndex(address) : nextColumn;
      if (column >= 0 && column < 16_384) nextColumn = column + 1;
      else column = -1;
    }
  });
  const countValue = (text: string) => {
    if (valueDepth && text.length) rowWidth = Math.max(rowWidth, column + 1);
  };
  sax.on('text', countValue);
  sax.on('cdata', countValue);
  sax.on('closetag', () => {
    if (depth === valueDepth) valueDepth = 0;
    if (depth === 4) column = -1;
    if (depth === 3 && inRow) {
      inRow = false;
      rowCount += 1;
      const number = declaredRowNumber(rowNumber, firstAddress) ?? previous + 1;
      previous = number;
      columnCount = Math.min(MAX_RENDERED_CELLS + 1, Math.max(columnCount, rowWidth, 1));
      // Every emitted row occupies at least one cell. Late rows still contribute
      // to the width and truncation notice even after the row index reaches its cap.
      if (rows.length < MAX_RENDERED_CELLS) rows.push({ start: rowStart, end: sax.position, number });
    }
    if (depth === 2) inSheetData = false;
    depth -= 1;
  });

  for (let start = 0; start < xml.length && indexable; start += XML_CHUNK_LENGTH) {
    sax.write(xml.slice(start, start + XML_CHUNK_LENGTH));
  }
  if (!indexable) return undefined;
  sax.close();
  return indexable && isWorksheet ? { rowCount, columnCount, rows } : undefined;
}
