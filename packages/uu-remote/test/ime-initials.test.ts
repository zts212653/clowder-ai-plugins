import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { SmartPinyinIme } from '../runtime/smart-ime.js';

const ime = new SmartPinyinIme();
type Result = { candidates: { text: string; consume: number }[] };

function assertVisible(result: Result, input: string, word: string) {
  const top = result.candidates.slice(0, 3);
  assert.ok(
    top.some((c) => c.text === word && c.consume === input.replaceAll("'", '').length),
    `${input}: ${JSON.stringify(top)}`,
  );
}

const sharedCases = [
  ['nh', '你好'], ['zg', '中国'], ['wm', '我们'], ['jxtj', '继续推进'],
  ['nih', '你好'], ['nhao', '你好'], ['niha', '你好'], ['weism', '为什么'],
  ['shurf', '输入法'], ['jxtuijin', '继续推进'],
  ["ni'h", '你好'], ['nihao', '你好'], ['shi', '是'],
];

test('instant browser suggestions support initials and mixed pinyin before RPC', async () => {
  const source = await readFile(new URL('../console/components/01-uu-ime.js', import.meta.url), 'utf8');
  const offline: { query(input: string): Result } = runInNewContext(`${source}\n__CLOWDER_UU_IME__`);
  for (const [input, word] of sharedCases) assertVisible(offline.query(input), input, word);
});

test('real Rime dictionary keeps shorthand visible when RPC replaces browser suggestions', async () => {
  const dictionaryCases = [['ruanj', '软件'], ['rjian', '软件'], ['beij', '北京'], ['zhongg', '中国'], ['zguo', '中国']];
  for (const [input, word] of [...sharedCases, ...dictionaryCases]) {
    assertVisible(await ime.query(input), input, word);
  }
});

test('abbreviations respect separators, preserve exact input and leave room for partial picks', async () => {
  assert.ok(!(await ime.query("n'ih")).candidates.some((c) => c.text === '你好'));
  for (const [input, word] of [['shi', '是'], ['xian', '先'], ["xi'an", '西安'], ['fangan', '方案'], ['nihao', '你好']]) {
    assert.equal((await ime.query(input)).candidates[0].text, word);
  }
  const { candidates } = await ime.query('nih');
  assert.ok(candidates.slice(0, 5).some((c) => c.text === '你' && c.consume === 2));
  assert.equal(new Set(candidates.map((c) => c.text)).size, candidates.length);
  const pair = await ime.query('nhsj');
  assert.deepEqual(pair.candidates[0], { text: '你好', consume: 2 });
  assertVisible(await ime.query('sj'), 'sj', '世界');
});
