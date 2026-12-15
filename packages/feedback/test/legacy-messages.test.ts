import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { localize } from '../src/language.js';
import { legacyEnglish, storedFields } from '../src/messages-legacy-en.js';
import { english } from '../src/messages-en.js';
import { cjk, cjkLiterals } from './cjk-literals.js';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
/** Git output, or undefined when git or the object is not available (a shallow CI checkout keeps no history). */
function git(...args: string[]): string | undefined {
  const result = spawnSync('git', ['-C', packageDirectory, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return result.status === 0 ? result.stdout : undefined;
}
/** Chinese the current source writes, leaving out the English catalogs themselves. */
async function currentSourceText() {
  const source = new URL('../src/', import.meta.url);
  const catalogs = new Set(['language.ts', 'messages-en.ts', 'messages-legacy-en.ts']);
  const texts = new Set<string>();
  for (const file of (await readdir(source)).filter(name => name.endsWith('.ts') && !catalogs.has(name))) {
    for (const { text } of await cjkLiterals(new URL(file, source))) texts.add(text);
  }
  return texts;
}

test('legacy English covers text earlier releases stored, with checkable provenance', async t => {
  const current = await currentSourceText();
  assert.ok(legacyEnglish.size > 0);
  for (const [chinese, entry] of legacyEnglish) {
    assert.ok(!current.has(chinese) && !english.has(chinese), `${chinese}: still in current source, so it belongs in src/messages-en.ts`);
    assert.ok(storedFields.includes(entry.field), `${chinese}: ${entry.field}`);
    assert.match(entry.firstRelease, /^\d+\.\d+\.\d+(?:-[\w.]+)?$/u);
    assert.match(entry.commit, /^[0-9a-f]{40}$/u);
    assert.match(entry.path, /^packages\/feedback\/src\/[\w-]+\.ts$/u);
    assert.doesNotMatch(entry.english, cjk);
    assert.equal(localize(chinese, 'en'), entry.english);
    assert.equal(localize(chinese, 'zh'), chinese);
    const source = git('show', `${entry.commit}:${entry.path}`);
    if (source === undefined) {
      t.diagnostic(`git history unavailable; provenance format checked only for ${entry.commit}:${entry.path}`);
      continue;
    }
    assert.ok(source.includes(chinese), `${entry.commit}:${entry.path} does not contain ${chinese}`);
    assert.match(git('show', `${entry.commit}:packages/feedback/package.json`) ?? '', new RegExp(`"version": "${entry.firstRelease.replaceAll('.', '\\.')}"`, 'u'),
      `${entry.commit} is not the ${entry.firstRelease} source`);
  }
});

/** Chinese written as a value of a stored status field the panel shows. */
function storedStatusText(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const collect = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && cjk.test(node.text)) found.push(node.text);
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        && (storedFields as readonly string[]).includes(node.name.text)) collect(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('every status text any earlier source stored for the panel has English', async t => {
  const commits = git('log', '--format=%H', '--', 'src')?.trim().split('\n').filter(Boolean) ?? [];
  if (commits.length < 2) {
    t.diagnostic('git history unavailable; src/messages-legacy-en.ts provenance is checked by format only');
    return;
  }
  const missing = new Set<string>();
  for (const commit of commits) {
    for (const path of (git('ls-tree', '-r', '--name-only', commit, '--', 'src') ?? '').trim().split('\n').filter(name => name.endsWith('.ts'))) {
      for (const text of storedStatusText(path, git('show', `${commit}:./${path}`) ?? '')) {
        if (cjk.test(localize(text, 'en'))) missing.add(`${commit.slice(0, 8)} ${path}: ${text}`);
      }
    }
  }
  assert.deepEqual([...missing], [], 'add English to src/messages-legacy-en.ts with its provenance');
});
