import assert from 'node:assert/strict';
import test from 'node:test';
import { applyListIndent } from './docx-list-indent';

test('read-only numbered and bulleted levels inherit their numbering indentation independently', () => {
  for (const [ilvl, indentLeft, hanging] of [[0, 360, 180], [1, 900, 240], [2, 1440, 360]]) {
    const properties = new Map<string, string>();
    applyListIndent({ setProperty: (key, value) => properties.set(key, value) }, { ilvl }, { indentLeft, hanging });
    assert.equal(properties.get('--li-left'), `${indentLeft / 20}pt`);
    assert.equal(properties.get('--li-hang'), `${hanging / 20}pt`);
    assert.equal(properties.get('--li-level'), String(ilvl));
  }
});

test('preserves direct paragraph indents, including zero, and supplies depth when the level has no geometry', () => {
  const properties = new Map<string, string>([['--li-left', '0pt'], ['--li-hang', '12pt']]);
  const style = { setProperty: (key: string, value: string) => properties.set(key, value) };
  applyListIndent(style, { ilvl: 2, indentLeft: 0, indentFirstLine: -240 }, { indentLeft: 900, hanging: 360 });
  assert.deepEqual(Object.fromEntries(properties), { '--li-left': '0pt', '--li-hang': '12pt', '--li-level': '2' });
  properties.clear();
  applyListIndent(style, { ilvl: 1 }, undefined);
  assert.deepEqual(Object.fromEntries(properties), { '--li-level': '1' });
});
