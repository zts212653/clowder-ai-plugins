import { cp, lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Chrome remembers the physical unpacked path. Only this projection is replaced;
// the versioned artifact remains the audit and native-host execution source.
export async function projectChromeExtension(source, root, signal) {
  const destination = join(root, 'chrome-extension');
  const stage = await mkdtemp(join(root, '.chrome-extension-'));
  const next = join(stage, 'next');
  const previous = join(stage, 'previous');
  let retainBackup = false;
  try {
    await cp(source, next, { recursive: true, dereference: false });
    signal?.throwIfAborted();
    let installed;
    try {
      installed = await lstat(destination);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (installed && !installed.isDirectory())
      throw new Error('CHROME_EXTENSION_DIRECTORY_NOT_REGULAR');
    if (installed) await rename(destination, previous);
    try {
      await rename(next, destination);
    } catch (error) {
      if (installed) {
        try {
          await rename(previous, destination);
        } catch (rollbackError) {
          retainBackup = true;
          throw new AggregateError([error, rollbackError], `CHROME_EXTENSION_RESTORE_FAILED: ${previous}`);
        }
      }
      throw error;
    }
    return destination;
  } finally {
    if (!retainBackup) await rm(stage, { recursive: true, force: true });
  }
}
