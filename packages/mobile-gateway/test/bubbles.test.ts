// A cat reply's final text as bubbles for the lead presentation (protocol v1, `Message.bubbles`).
// All text here is made up (the repository is public).
import assert from 'node:assert/strict';
import test from 'node:test';
import { splitBubbles } from '../src/model/bubbles.ts';

/** The protocol's promise: joining the bubbles with one blank line gives the text back. */
function assertJoinsBack(text: string): void {
  const bubbles = splitBubbles(text);
  assert.equal(bubbles.join('\n\n'), text, 'joined bubbles');
  assert.ok(bubbles.every((b) => b.trim() !== '' && b === b.replace(/^(\s*\n)+/, '') && !/\n\s*$/.test(b)), 'no blank bubble, no blank edge lines');
}

test('paragraphs split at blank lines, Chinese and English alike; one paragraph is one bubble', () => {
  const zh = '目标是单卡 18 ms 以内，现在 18.8 ms。\n\n还差一点，我让 A 队再跑一轮对照。\n预计半小时出数。';
  assert.deepEqual(splitBubbles(zh), ['目标是单卡 18 ms 以内，现在 18.8 ms。', '还差一点，我让 A 队再跑一轮对照。\n预计半小时出数。']);
  assertJoinsBack(zh);
  const en = 'The demo build is green.\n\nI will send the link once the phone run finishes.';
  assert.deepEqual(splitBubbles(en), ['The demo build is green.', 'I will send the link once the phone run finishes.']);
  assertJoinsBack(en);
  assert.deepEqual(splitBubbles('只有一句。'), ['只有一句。']);
});

test('extra blank lines between and around paragraphs make no empty bubbles', () => {
  assert.deepEqual(splitBubbles('\n\n第一段。\n\n\n\n第二段。\n  \n'), ['第一段。', '第二段。']);
  assert.deepEqual(splitBubbles(''), []);
  assert.deepEqual(splitBubbles(' \n\n '), []);
});

test('a fenced code block stays one bubble, blank lines inside it included', () => {
  const text = '跑这两步：\n\n```sh\npnpm build\n\n\npnpm test\n```\n\n跑完告诉我。';
  assert.deepEqual(splitBubbles(text), ['跑这两步：', '```sh\npnpm build\n\n\npnpm test\n```', '跑完告诉我。']);
  assertJoinsBack(text);
  // A tilde fence closes only on its own kind; an unclosed fence runs to the end.
  assert.deepEqual(splitBubbles('~~~\na\n\n```\n\nb\n~~~\n\nafter'), ['~~~\na\n\n```\n\nb\n~~~', 'after']);
  assert.deepEqual(splitBubbles('before\n\n```js\nconst a = 1;\n\nconst b = 2;'), ['before', '```js\nconst a = 1;\n\nconst b = 2;']);
});

test('a line that starts with ``` but carries another backtick is inline code, not a fence', () => {
  const text = '```pnpm test``` 跑过了。\n\n下一段照常分开。\n\n```sh\nls\n\npwd\n```';
  assert.deepEqual(splitBubbles(text), ['```pnpm test``` 跑过了。', '下一段照常分开。', '```sh\nls\n\npwd\n```']);
  assertJoinsBack(text);
  assert.deepEqual(splitBubbles('```js `x`\n\nafter'), ['```js `x`', 'after']);
  // A tilde fence's info string may hold backticks: it still opens.
  assert.deepEqual(splitBubbles('~~~ `demo`\na\n\nb\n~~~\n\nafter'), ['~~~ `demo`\na\n\nb\n~~~', 'after']);
});

test('a list stays one bubble (loose items and indented continuations too); the paragraph after it is its own', () => {
  const text = 'Three things:\n\n- the gateway is done\n- the app is half way\n  (the composer is left)\n\n- the watch waits\n\nThat is all for now.';
  assert.deepEqual(splitBubbles(text), [
    'Three things:',
    '- the gateway is done\n- the app is half way\n  (the composer is left)\n\n- the watch waits',
    'That is all for now.',
  ]);
  assertJoinsBack(text);
  const numbered = '1. 先读现状页\n\n   读完再决定。\n2. 再跑对照\n\n下一步等你。';
  assert.deepEqual(splitBubbles(numbered), ['1. 先读现状页\n\n   读完再决定。\n2. 再跑对照', '下一步等你。']);
  assertJoinsBack(numbered);
  // A code block inside a list item belongs to the item.
  const withCode = '* 改这里：\n\n  ```ts\n  a();\n\n  b();\n  ```\n* 然后提交';
  assert.deepEqual(splitBubbles(withCode), [withCode]);
  // Emphasis and a thematic break are not list items.
  assert.deepEqual(splitBubbles('*注意* 这一段。\n\n---\n\n下一段。'), ['*注意* 这一段。', '---', '下一段。']);
});

test('a table and a quote each stay one bubble, the text around them kept apart', () => {
  const table = '对照结果：\n\n| 队 | 现在 |\n|---|---|\n| A | 18.8 ms |\n| B | 19.4 ms |\n\nA 队更近。';
  assert.deepEqual(splitBubbles(table), ['对照结果：', '| 队 | 现在 |\n|---|---|\n| A | 18.8 ms |\n| B | 19.4 ms |', 'A 队更近。']);
  assertJoinsBack(table);
  const quote = 'You said:\n\n> keep the old numbers\n>\n> until Friday\n\nDone that way.';
  assert.deepEqual(splitBubbles(quote), ['You said:', '> keep the old numbers\n>\n> until Friday', 'Done that way.']);
  assertJoinsBack(quote);
});
