import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_LABEL_COLOR, HOME_LABEL_NAME, labelIdsNamed, LEAD_LABEL_NAME, withHomePin } from '../src/model/labels.ts';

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

test('the labels named 「首页」 or 「指挥」 now: every one with that name (trimmed), in the owner\'s order', () => {
  assert.deepEqual(labelIdsNamed(labels, HOME_LABEL_NAME), ['lbl_demo_home', 'lbl_demo_home_2']);
  assert.deepEqual(labelIdsNamed(labels, LEAD_LABEL_NAME), ['lbl_demo_lead']);
  assert.deepEqual(labelIdsNamed([{ id: 'lbl_demo_work', name: '示例：工作' }], HOME_LABEL_NAME), []);
  assert.deepEqual(labelIdsNamed([], HOME_LABEL_NAME), []);
  assert.deepEqual(labelIdsNamed([{ id: 'lbl_demo_x', name: '首页的事' }], HOME_LABEL_NAME), []);
  assert.deepEqual(labelIdsNamed([{ id: 'lbl_demo_x', name: '「指挥」' }], LEAD_LABEL_NAME), []);
});

test('withHomePin: pin appends the first 「首页」 unless one is there; unpin removes every one; other ids keep their order', () => {
  const home = ['lbl_demo_home', 'lbl_demo_home_2'];
  assert.deepEqual(withHomePin(['lbl_demo_a', 'lbl_demo_b'], home, true), ['lbl_demo_a', 'lbl_demo_b', 'lbl_demo_home']);
  assert.deepEqual(withHomePin(['lbl_demo_a', 'lbl_demo_home_2', 'lbl_demo_b'], home, true), ['lbl_demo_a', 'lbl_demo_home_2', 'lbl_demo_b']);
  assert.deepEqual(withHomePin(['lbl_demo_home', 'lbl_demo_a', 'lbl_demo_home_2', 'lbl_demo_b'], home, false), ['lbl_demo_a', 'lbl_demo_b']);
  assert.deepEqual(withHomePin(['lbl_demo_a'], home, false), ['lbl_demo_a']);
  assert.deepEqual(withHomePin([], home, true), ['lbl_demo_home']);
  assert.deepEqual(withHomePin(['lbl_demo_a'], [], false), ['lbl_demo_a']);
});
