import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_RENDERED_CELLS } from './spreadsheet-extract.js';
import { indexWorksheet } from './worksheet-index.js';

test('indexes exact row spans and sparse row numbers across XML chunks', () => {
  const rows = [
    '<row r="1"><c r="A1"/></row>',
    '<row><c r="C5"><v>5</v></c></row>',
    '<row r="7"/>',
    '<row/>',
  ];
  const start = '<worksheet><sheetData>';
  const xml = start + ' '.repeat(64 * 1024 - start.length - 2) + rows.join('') + '</sheetData></worksheet>';
  const index = indexWorksheet(xml);
  assert.ok(index);
  assert.equal(index.rowCount, 4);
  assert.equal(index.columnCount, 3);
  assert.deepEqual(index.rows.map(({ number }) => number), [1, 5, 7, 8]);
  assert.deepEqual(index.rows.map(({ start, end }) => xml.slice(start, end)), rows);
});

test('an XFD cell in a later row sets the width used by the render budget', () => {
  const index = indexWorksheet(
    '<worksheet><sheetData><row r="1"><c r="A1"/></row><row r="83"><c r="XFD83"><v>1</v></c></row></sheetData></worksheet>',
  );
  assert.ok(index);
  assert.equal(index.columnCount, 16_384);
  assert.equal(Math.floor(MAX_RENDERED_CELLS / index.columnCount), 1);
});

test('a style-only far column leaves the text grid at its populated width', () => {
  const xml = '<worksheet><sheetData><row><c r="A1"><v>1</v></c><c r="XFD1" s="2"/></row></sheetData></worksheet>';
  assert.equal(indexWorksheet(xml)?.columnCount, 1);
});

test('leaves a document type declaration to the original worksheet parser', () => {
  assert.equal(indexWorksheet('<!DOCTYPE worksheet><worksheet><sheetData><row r="1"/></sheetData></worksheet>'), undefined);
});

test('leaves repeated sheetData elements to the original worksheet parser', () => {
  assert.equal(indexWorksheet('<worksheet><sheetData/><sheetData/></worksheet>'), undefined);
});

test('leaves row or cell address entities to the original worksheet parser', () => {
  assert.equal(indexWorksheet('<worksheet><sheetData><row r="&#x35;"/></sheetData></worksheet>'), undefined);
  assert.equal(indexWorksheet('<worksheet><sheetData><row><c r="A&#x35;"/></row></sheetData></worksheet>'), undefined);
});

test('leaves invalid worksheet XML to the original parser and error handling', () => {
  assert.equal(indexWorksheet('<worksheet><sheetData><row></sheetData></worksheet>'), undefined);
});
