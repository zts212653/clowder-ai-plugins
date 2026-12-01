import { SaxesParser } from 'saxes';
import {
  columnIndex, declaredRowNumber, isHidden, MAX_RENDERED_CELLS, visibleColumnPositions, type WorksheetIndex,
} from './spreadsheet-extract';

const XML_CHUNK_LENGTH = 64 * 1024;

export function indexWorksheet(xml: string): WorksheetIndex | undefined {
  const sax = new SaxesParser({ xmlns: false });
  const rows: { start: number; end: number; number: number }[] = [];
  let indexable = true;
  let isWorksheet = false;
  let inSheetData = false;
  let seenSheetData = false;
  let inRow = false;
  let inColumns = false;
  let rowHidden = false;
  const hiddenColumns: { min?: string; max?: string }[] = [];
  let columnPositions: Int32Array | undefined;
  let hasVisibleColumns = true;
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
    if (depth === 2 && isWorksheet && tag.name === 'cols') {
      if (seenSheetData) indexable = false;
      inColumns = true;
    }
    if (depth === 3 && inColumns && tag.name === 'col' && isHidden(tag.attributes.hidden?.trim())) {
      hiddenColumns.push({ min: tag.attributes.min, max: tag.attributes.max });
    }
    if (depth === 2 && isWorksheet && tag.name === 'sheetData') {
      columnPositions = visibleColumnPositions(hiddenColumns);
      hasVisibleColumns = columnPositions?.some(Boolean) !== false;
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
      rowHidden = isHidden(tag.attributes.hidden?.trim());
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
    if (valueDepth && text.length) rowWidth = Math.max(rowWidth, columnPositions ? columnPositions[column]! : column + 1);
  };
  sax.on('text', countValue);
  sax.on('cdata', countValue);
  sax.on('closetag', () => {
    if (depth === valueDepth) valueDepth = 0;
    if (depth === 4) column = -1;
    if (depth === 3 && inRow) {
      inRow = false;
      const number = declaredRowNumber(rowNumber, firstAddress) ?? previous + 1;
      previous = number;
      if (!rowHidden && hasVisibleColumns) {
        rowCount += 1;
        columnCount = Math.min(MAX_RENDERED_CELLS + 1, Math.max(columnCount, rowWidth, 1));
        // Late visible rows still contribute to the width after the index reaches its cap.
        if (rows.length < MAX_RENDERED_CELLS) rows.push({ start: rowStart, end: sax.position, number });
      }
    }
    if (depth === 2) inSheetData = inColumns = false;
    depth -= 1;
  });

  for (let start = 0; start < xml.length && indexable; start += XML_CHUNK_LENGTH) {
    sax.write(xml.slice(start, start + XML_CHUNK_LENGTH));
  }
  if (!indexable) return undefined;
  sax.close();
  return indexable && isWorksheet ? { rowCount, columnCount, rows, columnPositions } : undefined;
}
