import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function hostEffectModule(module) {
  const effectGuard = process.argv.find((arg) => arg.startsWith('--effect-runtime='))?.slice('--effect-runtime='.length);
  if (!effectGuard || !isAbsolute(effectGuard)) throw new Error('The admitted native effect runtime is unavailable');
  return import(pathToFileURL(join(dirname(effectGuard), module)).href);
}
