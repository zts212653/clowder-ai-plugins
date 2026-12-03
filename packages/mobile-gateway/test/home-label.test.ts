import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_LABEL_COLOR, HOME_LABEL_NAME, leadShortName, resolveHomeLabelId, withHomeLabel } from '../src/model/home-label.ts';

// All data is made up.
const labels = [
  { id: 'lbl_demo_work', name: '示例：工作' },
  { id: 'lbl_demo_home', name: ' 首页 ' },
  { id: 'lbl_demo_home_2', name: '首页' },
];

test('the home label is the owner label named 「首页」, created with a color the host accepts', () => {
  assert.equal(HOME_LABEL_NAME, '首页');
  assert.match(HOME_LABEL_COLOR, /^#[0-9a-fA-F]{6}$/);
});

test('resolve: the remembered id while it exists, else the first label named 「首页」 (trimmed), else null', () => {
  assert.equal(resolveHomeLabelId(labels, null), 'lbl_demo_home');
  assert.equal(resolveHomeLabelId(labels, 'lbl_demo_work'), 'lbl_demo_work'); // remembered, even under another name
  assert.equal(resolveHomeLabelId(labels, 'lbl_demo_deleted'), 'lbl_demo_home');
  assert.equal(resolveHomeLabelId([{ id: 'lbl_demo_work', name: '示例：工作' }], null), null);
  assert.equal(resolveHomeLabelId([], 'lbl_demo_home'), null);
  assert.equal(resolveHomeLabelId([{ id: 'lbl_demo_x', name: '首页的事' }], null), null);
});

test('withHomeLabel adds or removes only the home label and keeps every other id in order', () => {
  assert.deepEqual(withHomeLabel(['lbl_demo_a', 'lbl_demo_b'], 'lbl_demo_home', true), ['lbl_demo_a', 'lbl_demo_b', 'lbl_demo_home']);
  assert.deepEqual(withHomeLabel(['lbl_demo_a', 'lbl_demo_home', 'lbl_demo_b'], 'lbl_demo_home', true), ['lbl_demo_a', 'lbl_demo_home', 'lbl_demo_b']);
  assert.deepEqual(withHomeLabel(['lbl_demo_a', 'lbl_demo_home', 'lbl_demo_b'], 'lbl_demo_home', false), ['lbl_demo_a', 'lbl_demo_b']);
  assert.deepEqual(withHomeLabel(['lbl_demo_a'], 'lbl_demo_home', false), ['lbl_demo_a']);
  assert.deepEqual(withHomeLabel([], 'lbl_demo_home', true), ['lbl_demo_home']);
});

test('the home composer short name: the first tag that is not 「指挥」, else the first 8 characters', () => {
  assert.equal(leadShortName('「总」「指挥」家里的大事'), '总');
  assert.equal(leadShortName('「指挥」「学习」示例'), '学习');
  assert.equal(leadShortName('「指挥」示例推理优化'), '「指挥」示例推理');
  assert.equal(leadShortName('前端性能 整理思考 「指挥」'), '前端性能 整理思');
  assert.equal(leadShortName('示例：家里的大事'), '示例：家里的大事');
  assert.equal(leadShortName(null), '');
});
