import { spawn } from 'node:child_process';
import { once } from 'node:events';

const [command, prefix] = process.argv.slice(2);
const system = new Set([
  'APPDATA',
  'COMSPEC',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LOCALAPPDATA',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
]);
const env = Object.fromEntries(
  Object.entries(process.env).flatMap(([name, value]) => {
    if (system.has(name.toUpperCase())) return [[name, value]];
    return name.startsWith(prefix) ? [[name.slice(prefix.length), value]] : [];
  }),
);
const child = spawn(command, [], { cwd: process.cwd(), env, windowsHide: true, stdio: 'inherit' });
const [code] = await once(child, 'close');
process.exitCode = code ?? 1;
