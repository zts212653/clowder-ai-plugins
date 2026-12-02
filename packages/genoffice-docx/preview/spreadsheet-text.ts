/**
 * Read-only XLSX text preview model.
 *
 * The extractor in `spreadsheet-extract` emits plain text: one `# SheetName`
 * heading per worksheet and a JSON array of cells on each row line.
 *
 * Scope is deliberately narrow and the UI must say so: the extractor reads cell
 * text only. Cell styles, merged ranges, column widths, column/row headers and
 * number formats are not recovered, and dates stay as their raw serial values.
 */

/**
 * Row-number tag the extractor prefixes onto every emitted row line.
 *
 * Excel omits `<row>` entirely for a fully empty row, so the emitted order is not
 * the workbook's row numbering. The extractor carries the declared `r` attribute
 * through so the preview can show the row a reader would actually find in Excel.
 *
 * RS (U+001E) / US (U+001F) are forbidden in XML 1.0 character data, so no cell
 * value can produce these delimiters — the tag cannot be forged by file content.
 */
export const ROW_TAG_OPEN = '\u001e';
export const ROW_TAG_CLOSE = '\u001f';

/** `[rs]12[us]cells…` → the declared row number, or undefined when untagged. */
const ROW_TAG = new RegExp(`^${ROW_TAG_OPEN}(\\d+)${ROW_TAG_CLOSE}`, 'u');

/** A `# ` prefixed heading line introduces one worksheet. */
const SHEET_HEADING = /^# (.*)$/u;

export interface SpreadsheetRow {
  /** The worksheet row number the package declares for this row. */
  readonly number: number;
  readonly cells: readonly string[];
}

export interface SpreadsheetSheet {
  readonly name: string;
  readonly rows: readonly SpreadsheetRow[];
  /** Widest row in the sheet; the renderer pads shorter rows to this width. */
  readonly columnCount: number;
}

export interface SpreadsheetTextModel {
  readonly sheets: readonly SpreadsheetSheet[];
  /** True when the workbook contained no `# Sheet` section at all. */
  readonly empty: boolean;
}

/**
 * Split the extractor output into sheets.
 *
 * Upstream joins sections with `"\n\n"`, so a blank line always sits between two
 * sheets. That blank line belongs to the separator, not to the preceding
 * worksheet, and must not be rendered as an empty row.
 */
export function parseSpreadsheetText(text: string): SpreadsheetTextModel {
  // A trailing newline is a terminator, not an extra empty row.
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();

  const sheets: SpreadsheetSheet[] = [];
  let current: { name: string; rawRows: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    // Drop the separator blank line that precedes the next sheet heading.
    const rawRows = current.rawRows.at(-1) === '' ? current.rawRows.slice(0, -1) : current.rawRows;
    // A row keeps the package's declared number when the extractor tagged it. An
    // row with neither a declared number nor a cell address uses the running position.
    let previous = 0;
    const rows: SpreadsheetRow[] = rawRows.map((line) => {
      const tag = ROW_TAG.exec(line);
      const number = tag ? Number(tag[1]) : previous + 1;
      previous = number;
      return {
        number,
        cells: JSON.parse(tag ? line.slice(tag[0].length) : line) as string[],
      };
    });
    const columnCount = rows.reduce((widest, row) => Math.max(widest, row.cells.length), 0);
    sheets.push({ name: current.name, rows, columnCount });
  };

  for (const line of lines) {
    const heading = SHEET_HEADING.exec(line);
    if (heading) {
      flush();
      current = { name: heading[1] ?? '', rawRows: [] };
      continue;
    }
    // Content before any sheet heading cannot be attributed to a worksheet.
    if (!current) continue;
    current.rawRows.push(line);
  }
  flush();

  return { sheets, empty: sheets.length === 0 };
}
