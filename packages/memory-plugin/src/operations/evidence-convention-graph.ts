import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export type ConventionNode = {
  anchor: string;
  name: string;
  kind: 'l0_section' | 'l0_data_source';
  title: string;
  sourcePath?: string;
};
export type EvidenceConventionGraph = (anchor: string) => ConventionNode[];

/** Read only the two known compiler inputs inside the configured repository. */
export async function readEvidenceConventionGraph(projectRoot: string): Promise<EvidenceConventionGraph | undefined> {
  const root = await realpath(projectRoot).catch(() => undefined);
  if (!root) return undefined;
  const read = async (path: string) => {
    const physical = await realpath(resolve(root, path)).catch(() => undefined);
    if (!physical) return undefined;
    const local = relative(root, physical);
    if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return undefined;
    const info = await stat(physical);
    if (!info.isFile() || info.size > 256_000) return undefined;
    return readFile(physical, 'utf8');
  };
  const compiler = await read('scripts/compile-system-prompt-l0.mjs');
  if (!compiler) return undefined;
  const shared = /\bfrom\s+['"]@cat-cafe\/shared\/l0-input-capture['"]/u.test(compiler);
  const sectionMap = (text: string) =>
    text.match(/^(?:\s*export\s+)?\s*(?:const|let|var)\s+L0_SECTION_TEMPLATES\s*=\s*\{([\s\S]*?)^\s*\}/mu)?.[1];
  let sections = sectionMap(compiler);
  if (!sections && shared) sections = sectionMap((await read('packages/shared/src/l0-input-capture.ts')) ?? '');
  if (!sections) return undefined;
  const nodes: ConventionNode[] = [...sections.matchAll(/^\s*(\w+):\s*['"]([a-z0-9_.-]+\.md)['"]/gimu)].map(
    ([, template, name]) => ({
      name,
      anchor: name,
      kind: 'l0_section',
      title: name + ' — L0 section ({{' + template + '}})',
    }),
  );
  if (shared || /\bfrom\s+['"]@cat-cafe\/shared\/dossier['"]/u.test(compiler))
    nodes.push({
      anchor: 'doc:docs/team/cat-dossier',
      name: 'cat-dossier',
      kind: 'l0_data_source',
      sourcePath: 'docs/team/cat-dossier.md',
      title: 'cat-dossier — L0 data source (feeds {{TEAMMATE_ROSTER}})',
    });
  if (!nodes.length) return undefined;
  const keyOf = (node: ConventionNode) => [node.name, node.name.replace(/\.md$/u, ''), node.anchor];
  return (anchor) => {
    const matched =
      nodes.find((node) => keyOf(node).includes(anchor)) ??
      nodes.find((node) => keyOf(node).some((key) => key.includes(anchor) || anchor.includes(key)));
    if (!matched) return [];
    return nodes
      .filter((node) => node !== matched)
      .sort((left, right) => Number(left.kind === matched.kind) - Number(right.kind === matched.kind));
  };
}
