// The @ that reaches a cat on the host now, by the host's own rule (cat-cafe buildCatMentionHandles and
// the target resolver): 「问问」 writes it on the composer's first line. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { catHandle } from '../src/model/cat-handle.ts';

const cats = [
  { id: 'opus55', mentionPatterns: ['@示例宪宪', '@Opus55', '@布偶'] },
  { id: 'sonnet', mentionPatterns: ['@布偶', '@示例小布'] }, // shares 「@布偶」 with opus55
  { id: 'codex', mentionPatterns: ['@示例缅因'] },
  { id: 'gemini', mentionPatterns: ['@CODEX'] }, // takes the id fallback of codex
  { id: 'Neon' }, // no patterns of its own
  { id: 'resting', mentionPatterns: ['@示例休息'], available: false },
  { id: 'all', mentionPatterns: [] }, // its id would be a reserved word
];

test('a cat\'s own first pattern, lowercased', () => {
  assert.equal(catHandle('opus55', cats), '@示例宪宪');
  assert.equal(catHandle('codex', cats), '@示例缅因');
  assert.equal(catHandle('gemini', cats), '@codex'); // lowercased, as the host matches it
});

test('a pattern another cat also lists is skipped', () => {
  assert.equal(catHandle('sonnet', cats), '@示例小布');
  const shared = [
    { id: 'a', mentionPatterns: ['@示例同名'] },
    { id: 'b', mentionPatterns: ['@示例同名'] },
  ];
  assert.equal(catHandle('a', shared), '@a'); // nothing of its own left: its id
});

test('the id when no pattern is its own, unless another cat\'s pattern or a reserved word takes it', () => {
  assert.equal(catHandle('Neon', cats), '@neon');
  assert.equal(catHandle('codex', [{ id: 'codex' }, { id: 'gemini', mentionPatterns: ['@CODEX'] }]), null);
  assert.equal(catHandle('all', cats), null);
  for (const id of ['__none__', 'thread', '本帖', '全体猫', 'all-cats']) assert.equal(catHandle(id, [{ id }]), null, id);
});

test('a cat the host does not have, or marks unavailable, cannot be reached', () => {
  assert.equal(catHandle('gone', cats), null);
  assert.equal(catHandle('resting', cats), null);
  assert.equal(catHandle('opus55', [{ id: 'opus55', mentionPatterns: ['@示例宪宪'], available: true }]), '@示例宪宪');
});

test('a pattern written without @ is never a handle: the host only reads one where an @ stands', () => {
  const plain = [{ id: 'cat-a', mentionPatterns: ['示例无符号', '@示例有符号'] }];
  assert.equal(catHandle('cat-a', plain), '@示例有符号');
  assert.equal(catHandle('cat-a', [{ id: 'cat-a', mentionPatterns: ['示例无符号'] }]), '@cat-a');
});

test('a cat\'s own pattern that is a group mention is skipped like a shared one', () => {
  const group = [
    { id: 'a', mentionPatterns: ['@all', '@全体示例', '@THREAD', '@本帖', '@示例阿一'] },
    { id: 'b', mentionPatterns: ['@all-示例', '@全体参与者'] },
  ];
  assert.equal(catHandle('a', group), '@示例阿一');
  assert.equal(catHandle('b', group), '@b');
});
