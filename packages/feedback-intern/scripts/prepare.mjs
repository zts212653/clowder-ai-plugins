import { copyFile, cp, mkdir, rm } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const shared = new URL('../feedback/', root);
const build = new URL('.build/', root);
// Reuse the reviewed feedback analysis orchestration, evidence budgets and
// report parser. The CodeHub-only prompt, sanitizer, config and UI stay local;
// no submission adapter, login, token or upload code is copied.
await rm(build, { recursive: true, force: true });
for (const [folder, files] of Object.entries({
  src: ['analysis.ts', 'collect-evidence.ts', 'evidence-summary.ts', 'diagnostic-environment.ts', 'report.ts'],
  ui: ['report.js'],
})) {
  const target = new URL(folder + '/', build);
  await mkdir(target, { recursive: true });
  await cp(new URL(folder + '/', root), target, { recursive: true });
  for (const file of files) {
    await copyFile(new URL(folder + '/' + file, shared), new URL(file, target));
  }
}
await cp(new URL('assets/diagnostics/', shared), new URL('assets/diagnostics/', root), { recursive: true });
