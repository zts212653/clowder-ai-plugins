/**
 * Bounded XLSX text extraction for the read-only preview surface.
 *
 * The cell-reading logic is the upstream GenOffice 0.8.1039 `file-parse`
 * extractor (`packages/file-parse/src/xlsx.ts`, frozen at v0.8.1039, sha256 in
 * `source-lock.json`). The preview differs in how worksheet rows and zip entries are
 * loaded. Upstream calls `JSZip.file(path).async('text')` straight off
 * `JSZip.loadAsync(bytes)`, which has no size bound. A preview surface renders
 * whatever the user points at, so every read here goes through
 * `createPreviewEntryReader` and is charged against the shared preview budget.
 *
 * Keep the parsing semantics below byte-for-byte close to upstream: changing
 * them silently changes what the preview shows.
 */
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import { createPreviewEntryReader, type PreviewZipEntry } from '../src/preview-archive';
import { ROW_TAG_CLOSE, ROW_TAG_OPEN, type SpreadsheetRow } from './spreadsheet-text';

// Text fidelity: no trim (xml:space="preserve" runs carry the spaces between words),
// no numeric coercion of tag values (otherwise <t>02139</t> becomes a number and loses characters)
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: false,
  parseTagValue: false,
  htmlEntities: true,
  // trimValues also governs attributes; nothing read here (r:id, Target, cell ref, sheet
  // name) carries meaningful edge whitespace, and an untrimmed Target builds the wrong zip
  // path, which silently drops the whole sheet
  attributeValueProcessor: (_name: string, value: string) => value.trim(),
});

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** unwrap a fast-xml-parser text node (plain value, or { '#text': ... } when it carried attributes) */
function textOf(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'object' && !Array.isArray(node)) {
    return textOf((node as Record<string, unknown>)['#text']);
  }
  return String(node);
}

/** shared string entry: <si><t>…</t></si> or rich-text runs <si><r><t>…</t></r>…</si> */
function sharedStringText(si: Record<string, unknown>): string {
  if (si['t'] !== undefined) return textOf(si['t']);
  return asArray(si['r'] as unknown)
    .map((run) => textOf((run as Record<string, unknown>)['t']))
    .join('');
}

const MAX_WORKSHEET_COLUMNS = 16_384;

export function isHidden(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/** Map each source column to its 1-based position in the preview, or zero if hidden. */
export function visibleColumnPositions(hiddenColumns: readonly { min?: string; max?: string }[]) {
  let positions: Int32Array | undefined;
  for (const { min, max } of hiddenColumns) {
    const first = Number(min);
    const last = Number(max);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > MAX_WORKSHEET_COLUMNS) {
      continue;
    }
    positions ??= new Int32Array(MAX_WORKSHEET_COLUMNS + 1);
    positions[first - 1]! += 1;
    positions[last]! -= 1;
  }
  if (!positions) return undefined;

  // Prefix sums mark the union of hidden ranges without iterating each range's width.
  let hidden = 0;
  let visible = 0;
  for (let index = 0; index < MAX_WORKSHEET_COLUMNS; index += 1) {
    hidden += positions[index]!;
    positions[index] = hidden ? 0 : ++visible;
  }
  return positions.subarray(0, MAX_WORKSHEET_COLUMNS);
}

/** "BC12" → zero-based column index 54 */
export function columnIndex(cellRef: string): number {
  let index = 0;
  for (const ch of cellRef) {
    if (ch < 'A' || ch > 'Z') break;
    index = index * 26 + (ch.charCodeAt(0) - 64);
    if (index > MAX_WORKSHEET_COLUMNS) return -1;
  }
  return index - 1;
}

interface Cell {
  '@_r'?: string;
  '@_t'?: string;
  v?: unknown;
  is?: Record<string, unknown>;
}

function cellText(cell: Cell, shared: string[]): string {
  const type = cell['@_t'] ?? '';
  if (type === 'inlineStr') return cell.is ? sharedStringText(cell.is) : '';
  // <v> is ST_Xstring so it reaches the caller verbatim; the two reads that need it as a
  // scalar handle their own whitespace (Number tolerates it, the boolean compare strips it)
  const value = textOf(cell.v);
  if (type === 's') return value === '' ? '' : shared[Number(value)] ?? '';
  if (type === 'b') return value.trim() === '1' ? 'TRUE' : 'FALSE';
  return value;
}

interface WorksheetRow {
  '@_r'?: string;
  '@_hidden'?: string;
  c?: Cell | Cell[];
}

interface WorksheetColumn {
  '@_min'?: string;
  '@_max'?: string;
  '@_hidden'?: string;
}

interface Worksheet {
  cols?: { col?: WorksheetColumn | WorksheetColumn[] };
  sheetData?: { row?: WorksheetRow | WorksheetRow[] };
}

interface SheetEntry {
  '@_state'?: string;
  '@_name'?: string;
  '@_r:id'?: string;
}

interface Relationship {
  '@_Id'?: string;
  '@_Target'?: string;
}

export const MAX_RENDERED_CELLS = 20_000;
export const MAX_WORKBOOK_CELLS = 80_000;
export const MAX_PREVIEW_SHEETS = 32;

export interface WorksheetIndex {
  rowCount: number;
  columnCount: number;
  rows: readonly { start: number; end: number; number: number }[];
  columnPositions?: Int32Array;
}

export interface PreviewSheet {
  name: string;
  rowCount: number;
  columnCount: number;
  visibleRows: number;
  readRows(start: number, end: number): readonly SpreadsheetRow[];
}

export function declaredRowNumber(row?: string, firstAddress?: string): number | undefined {
  const number = Number(row ?? firstAddress?.match(/\d+$/u)?.[0]);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function parseWorksheet(xml: string): Worksheet | undefined {
  return (parser.parse(xml) as { worksheet?: Worksheet }).worksheet;
}

function visitTextCells(
  cellNodes: Cell[],
  shared: string[],
  columnPositions?: Int32Array,
  accept?: (column: number, text: string) => void,
): number {
  let next = 0;
  let width = 1;
  for (const cell of cellNodes) {
    const col = cell['@_r'] ? columnIndex(cell['@_r']) : next;
    if (col < 0 || col >= MAX_WORKSHEET_COLUMNS) continue;
    next = col + 1;
    const position = columnPositions ? columnPositions[col]! : next;
    if (position === 0) continue;
    const text = cellText(cell, shared);
    if (text === '') continue;
    width = Math.max(width, position);
    accept?.(position - 1, text);
  }
  return width;
}

function readCells(cellNodes: Cell[], shared: string[], columnPositions?: Int32Array): string[] {
  const cells: string[] = [];
  visitTextCells(cellNodes, shared, columnPositions, (col, text) => {
    while (cells.length < col) cells.push('');
    cells[col] = text;
  });
  return cells.length ? cells : [''];
}

/**
 * Decompress each workbook part through one bounded reader. JSZip's internal
 * stream is the frozen implementation used by the archive budget.
 */
async function readSheets<T>(
  bytes: Uint8Array,
  readSheet: (name: string, xml: string, shared: string[]) => T,
  canReadSheet: () => boolean,
  visibility: 'all' | 'visible',
) {
  const zip = await JSZip.loadAsync(bytes);
  // One reader, so every part read is charged against the same total budget.
  const reader = createPreviewEntryReader(zip.files as unknown as Record<string, PreviewZipEntry>);

  const workbookXml = await reader.readText('xl/workbook.xml');
  if (!workbookXml) throw new Error('Invalid xlsx: missing xl/workbook.xml');

  // Sheet order and names come from workbook.xml; r:id maps to the actual sheet path via the workbook rels
  const workbook = parser.parse(workbookXml) as { workbook?: { sheets?: { sheet?: SheetEntry | SheetEntry[] } } };
  const allSheets = asArray(workbook.workbook?.sheets?.sheet);
  const sheets = visibility === 'visible'
    ? allSheets.filter(sheet => sheet['@_state'] !== 'hidden' && sheet['@_state'] !== 'veryHidden')
    : allSheets;

  const relsXml = await reader.readText('xl/_rels/workbook.xml.rels');
  const relTargets = new Map<string, string>();
  if (relsXml) {
    const rels = parser.parse(relsXml) as { Relationships?: { Relationship?: Relationship | Relationship[] } };
    for (const rel of asArray(rels.Relationships?.Relationship)) {
      const target = String(rel['@_Target'] ?? '');
      relTargets.set(
        String(rel['@_Id'] ?? ''),
        target.startsWith('/') ? target.slice(1) : `xl/${target}`,
      );
    }
  }

  const shared: string[] = [];
  const sharedXml = await reader.readText('xl/sharedStrings.xml');
  if (sharedXml) {
    const sst = parser.parse(sharedXml) as { sst?: { si?: Record<string, unknown> | Record<string, unknown>[] } };
    for (const si of asArray(sst.sst?.si)) {
      shared.push(sharedStringText(si));
    }
  }

  const result: T[] = [];
  let truncated = sheets.length > MAX_PREVIEW_SHEETS;
  for (const sheet of sheets.slice(0, MAX_PREVIEW_SHEETS)) {
    if (!canReadSheet()) {
      truncated = true;
      break;
    }
    const path = relTargets.get(String(sheet['@_r:id'] ?? ''));
    const xml = path ? await reader.readText(path) : undefined;
    if (xml) result.push(readSheet(String(sheet['@_name'] ?? ''), xml, shared));
  }
  return { sheets: result, sheetCount: sheets.length, truncated };
}

/** Reference extraction used by the workbook fidelity tests. */
export async function xlsxToText(bytes: Uint8Array): Promise<string> {
  const sections = await readSheets(bytes, (name, xml, shared) => {
    const lines = asArray(parseWorksheet(xml)?.sheetData?.row).map((row) => {
      const cellNodes = asArray(row.c);
      const number = declaredRowNumber(row['@_r'], cellNodes.find((cell) => cell['@_r'])?.['@_r']);
      const tag = number === undefined ? '' : `${ROW_TAG_OPEN}${number}${ROW_TAG_CLOSE}`;
      return tag + JSON.stringify(readCells(cellNodes, shared));
    });
    return [`# ${name}`, ...lines].join('\n');
  }, () => true, 'all');
  return sections.sheets.join('\n\n');
}

export async function readXlsxPreview(
  bytes: Uint8Array,
  indexWorksheet: (xml: string) => WorksheetIndex | undefined,
): Promise<{ sheets: PreviewSheet[]; sheetCount: number; truncated: boolean }> {
  let remaining = MAX_WORKBOOK_CELLS;
  let workbookCellsTruncated = false;
  const budgetRows = (rows: number, columns: number) => {
    const visible = Math.min(rows, Math.floor(Math.min(remaining, MAX_RENDERED_CELLS) / Math.max(1, columns)));
    if (visible < rows && remaining <= MAX_RENDERED_CELLS) workbookCellsTruncated = true;
    remaining -= visible * columns;
    return visible;
  };
  const book = await readSheets<PreviewSheet>(bytes, (name, xml, shared) => {
    const index = indexWorksheet(xml);
    if (!index) {
      // Keep the tolerant worksheet parser for layouts the index cannot handle.
      const worksheet = parseWorksheet(xml);
      const columnPositions = visibleColumnPositions(asArray(worksheet?.cols?.col)
        .filter((column) => isHidden(column['@_hidden']))
        .map((column) => ({ min: column['@_min'], max: column['@_max'] })));
      const hasVisibleColumns = columnPositions?.some(Boolean) !== false;
      let previous = 0;
      let columnCount = 0;
      const rows = asArray(worksheet?.sheetData?.row).flatMap((row) => {
        const cellNodes = asArray(row.c);
        const number = declaredRowNumber(row['@_r'], cellNodes.find((cell) => cell['@_r'])?.['@_r']) ?? previous + 1;
        previous = number;
        if (isHidden(row['@_hidden']) || !hasVisibleColumns) return [];
        columnCount = Math.max(columnCount, visitTextCells(cellNodes, shared, columnPositions));
        return [{ number, cellNodes }];
      });
      const visibleRows = budgetRows(rows.length, columnCount);
      return {
        name,
        rowCount: rows.length,
        columnCount,
        visibleRows,
        readRows: (start, end) => rows.slice(start, Math.min(end, visibleRows))
          .map(({ number, cellNodes }) => ({ number, cells: readCells(cellNodes, shared, columnPositions) })),
      };
    }
    const visibleRows = budgetRows(index.rowCount, index.columnCount);
    return {
      name,
      rowCount: index.rowCount,
      columnCount: index.columnCount,
      visibleRows,
      readRows(start, end) {
        const batch = index.rows.slice(start, Math.min(end, visibleRows));
        const rowXml = batch.map(({ start, end }) => xml.slice(start, end)).join('');
        const rows = asArray(parseWorksheet(`<worksheet><sheetData>${rowXml}</sheetData></worksheet>`)?.sheetData?.row);
        return rows.map((row, position) => ({
          number: batch[position]!.number,
          cells: readCells(asArray(row.c), shared, index.columnPositions),
        }));
      },
    };
  }, () => remaining > 0, 'visible');
  return { ...book, truncated: book.truncated || workbookCellsTruncated };
}
