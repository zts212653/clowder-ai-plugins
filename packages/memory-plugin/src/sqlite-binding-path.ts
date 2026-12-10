import { fileURLToPath } from 'node:url';

export function memorySqliteBinding(): string {
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  return fileURLToPath(new URL(`./native/${binding}`, import.meta.url));
}
