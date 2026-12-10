// F186 Phase B: dispatch CollectionManifest.scannerLevel → scanner instance

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FlatScanner } from './FlatScanner.js';

import { ProfileCollectionScanner } from './ProfileCollectionScanner.js';
import { StructuredScanner } from './StructuredScanner.js';

export function resolveCollectionScanner(manifest: {
  id: string;
  root: string;
  scannerLevel?: unknown;
  exclude?: string[];
}) {
  if (manifest.id === 'domain:user-profile') return new ProfileCollectionScanner(manifest.id, manifest.exclude);
  const level = manifest.scannerLevel === 'auto' ? detectScannerLevel(manifest.root) : manifest.scannerLevel;

  if (level === 0) return new FlatScanner(manifest.id, manifest.exclude);
  return new StructuredScanner(manifest.id, manifest.exclude);
}

export function detectScannerLevel(root: string): 0 | 1 {
  if (lstatSync(join(root, 'SUMMARY.md'), { throwIfNoEntry: false })?.isFile()) return 1;

  const docsDir = join(root, 'docs');
  if (lstatSync(docsDir, { throwIfNoEntry: false })?.isDirectory()) {
    try {
      const mdCount = readdirSync(docsDir, { withFileTypes: true }).filter(
        (f) => f.isFile() && f.name.endsWith('.md'),
      ).length;
      if (mdCount >= 3) return 1;
    } catch {
      /* skip unreadable */
    }
  }

  let total = 0;
  let withFrontmatter = 0;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      if (total >= 20) break;
      total++;
      try {
        const head = readFileSync(join(root, entry.name), 'utf-8').slice(0, 512);
        if (/^---\n/.test(head)) withFrontmatter++;
      } catch {
        /* skip unreadable */
      }
    }
  } catch {
    return 0;
  }

  return total > 0 && withFrontmatter / total >= 0.5 ? 1 : 0;
}
