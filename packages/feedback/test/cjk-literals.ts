import { readFile } from 'node:fs/promises';
import ts from 'typescript';

export const cjk = /[　-〿㐀-鿿＀-￯]/u;

export interface Literal { line: number; text: string; kind: 'string' | 'template' | 'regex' }

/** CJK text written in a source file as a string, a template (each substitution reads `${}`) or a regular expression. */
export async function cjkLiterals(file: URL): Promise<Literal[]> {
  const path = file.pathname;
  const source = ts.createSourceFile(path, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true,
    path.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const found: Literal[] = [];
  const add = (node: ts.Node, text: string, kind: Literal['kind']) => {
    if (cjk.test(text)) found.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text, kind });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node, node.text, 'string');
    else if (ts.isRegularExpressionLiteral(node)) add(node, node.text, 'regex');
    else if (ts.isTemplateExpression(node)) {
      add(node, [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join('${}'), 'template');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
