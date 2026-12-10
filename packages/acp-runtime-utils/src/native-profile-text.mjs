import { lstat, open } from 'node:fs/promises';

const maxBytes = 256 * 1024;

export async function readNativeProfileText(path, signal) {
  signal?.throwIfAborted();
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > maxBytes) return;
  await using file = await open(path, 'r');
  const actual = await file.stat();
  if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== entry.dev || actual.ino !== entry.ino ||
    actual.size > maxBytes) return;
  return file.readFile({ encoding: 'utf8', signal });
}
