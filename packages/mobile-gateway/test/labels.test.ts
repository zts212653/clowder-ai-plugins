import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_LABEL_COLOR, HOME_LABEL_NAME, LEAD_LABEL_NAME, resolveLabelId, withLabel } from '../src/model/labels.ts';

// All data is made up.
const labels = [
  { id: 'lbl_demo_work', name: '示例：工作' },
  { id: 'lbl_demo_home', name: ' 首页 ' },
  { id: 'lbl_demo_home_2', name: '首页' },
  { id: 'lbl_demo_lead', name: '指挥' },
];

test('「首页」 pins to home and is created with a color the host accepts; 「指挥」 marks a lead conversation', () => {
  assert.equal(HOME_LABEL_NAME, '首页');
  assert.equal(LEAD_LABEL_NAME, '指挥');
  assert.match(HOME_LABEL_COLOR, /^#[0-9a-fA-F]{6}$/);
});

test('resolve: the remembered id while it exists, else the first label with that name (trimmed), else null', () => {
  assert.equal(resolveLabelId(labels, HOME_LABEL_NAME, null), 'lbl_demo_home');
  assert.equal(resolveLabelId(labels, LEAD_LABEL_NAME, null), 'lbl_demo_lead');
  assert.equal(resolveLabelId(labels, HOME_LABEL_NAME, 'lbl_demo_work'), 'lbl_demo_work'); // remembered, even under another name
  assert.equal(resolveLabelId(labels, LEAD_LABEL_NAME, 'lbl_demo_deleted'), 'lbl_demo_lead');
  assert.equal(resolveLabelId([{ id: 'lbl_demo_work', name: '示例：工作' }], HOME_LABEL_NAME, null), null);
  assert.equal(resolveLabelId([], HOME_LABEL_NAME, 'lbl_demo_home'), null);
  assert.equal(resolveLabelId([{ id: 'lbl_demo_x', name: '首页的事' }], HOME_LABEL_NAME, null), null);
  assert.equal(resolveLabelId([{ id: 'lbl_demo_x', name: '「指挥」' }], LEAD_LABEL_NAME, null), null);
});

test('withLabel adds or removes only that label and keeps every other id in order', () => {
  assert.deepEqual(withLabel(['lbl_demo_a', 'lbl_demo_b'], 'lbl_demo_home', true), ['lbl_demo_a', 'lbl_demo_b', 'lbl_demo_home']);
  assert.deepEqual(withLabel(['lbl_demo_a', 'lbl_demo_home', 'lbl_demo_b'], 'lbl_demo_home', true), ['lbl_demo_a', 'lbl_demo_home', 'lbl_demo_b']);
  assert.deepEqual(withLabel(['lbl_demo_a', 'lbl_demo_home', 'lbl_demo_b'], 'lbl_demo_home', false), ['lbl_demo_a', 'lbl_demo_b']);
  assert.deepEqual(withLabel(['lbl_demo_a'], 'lbl_demo_home', false), ['lbl_demo_a']);
  assert.deepEqual(withLabel([], 'lbl_demo_home', true), ['lbl_demo_home']);
});
