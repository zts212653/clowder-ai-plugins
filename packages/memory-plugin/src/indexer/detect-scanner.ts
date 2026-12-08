import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CatCafeScanner } from './CatCafeScanner.js';
import { GenericRepoScanner } from './GenericRepoScanner.js';

const PROJECT_MANIFESTS = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'pom.xml',
  'build.gradle',
  'Gemfile',
  'composer.json',
  'pubspec.yaml',
];

function hasProjectManifest(dir: string): boolean {
  return PROJECT_MANIFESTS.some((f) => existsSync(join(dir, f)));
}

/** AC-A3: auto-select scanner + resolve the correct scan root (P1-1 fix) */
export function detectScanner(docsRoot: string, exclude?: string[]): { scanner: CatCafeScanner | GenericRepoScanner; scanRoot: string } {
  // Cat-café repos have features/ or decisions/ inside docsRoot
  if (existsSync(join(docsRoot, 'features')) || existsSync(join(docsRoot, 'decisions'))) {
    return { scanner: new CatCafeScanner(exclude), scanRoot: docsRoot };
  }
  // docsRoot itself might be a project root (has manifests directly)
  if (hasProjectManifest(docsRoot)) {
    return { scanner: new GenericRepoScanner(), scanRoot: docsRoot };
  }
  // Production path: docsRoot is a docs/ subdirectory — check parent for manifests
  const parentDir = resolve(docsRoot, '..');
  if (parentDir !== resolve(docsRoot) && hasProjectManifest(parentDir)) {
    return { scanner: new GenericRepoScanner(), scanRoot: parentDir };
  }
  // Default: CatCafeScanner (backward compatible)
  return { scanner: new CatCafeScanner(exclude), scanRoot: docsRoot };
}
