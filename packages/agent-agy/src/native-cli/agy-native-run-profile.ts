import { lstatSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { canonicalWin32Path, hardenWin32PrivateDirectoryAcl } from './native-file-security.ts';
import { prepareAgyAccountDataView } from './agy-account-data-view.ts';
import { isNativeLink } from './path-links.ts';

function directory(path: string, hardenWin32 = false): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isDirectory() || isNativeLink(path, entry)) {
      throw new Error(`Native run directory must not redirect: ${path}`);
    }
    return;
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (hardenWin32) {
    hardenWin32PrivateDirectoryAcl(path);
  }
}

/**
 * --gemini_dir owns configuration; --app_data_dir selects canonical account data.
 * Keep one normalized data pathname and a stable logical app identity across
 * disposable config roots. Launch also fences native database initialization.
 */
export function createAgyNativeRunProfile(
  profileHome: string,
  home: string,
  credentialHome?: string,
): {
  readonly home: string;
  readonly geminiDir: string;
  readonly appDataDir: string;
} {
  const account = canonicalWin32Path(profileHome);
  const data = join(account, '.gemini', 'antigravity-cli');
  const projects = join(account, '.gemini', 'config', 'projects');
  directory(join(account, '.gemini'), true);
  directory(data);
  directory(join(account, '.gemini', 'config'), true);
  directory(projects);
  const geminiDir = join(home, '.gemini');
  directory(geminiDir, true);
  directory(join(geminiDir, 'config'), true);
  symlinkSync(projects, join(geminiDir, 'config', 'projects'), process.platform === 'win32' ? 'junction' : 'dir');
  return {
    home,
    geminiDir,
    appDataDir: relative(geminiDir, credentialHome ? prepareAgyAccountDataView(account, credentialHome) : data),
  };
}
