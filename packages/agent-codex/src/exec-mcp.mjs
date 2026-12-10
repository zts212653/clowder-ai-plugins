import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

const { command, args, cwd, env } = JSON.parse(await readFile(process.argv[2], 'utf8'));
const controls = ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR'];
const environment = Object.fromEntries(controls.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []));
const child = spawn(command, args, { cwd, env: { ...environment, ...env }, stdio: 'inherit', windowsHide: true });
const [code] = await once(child, 'close');
process.exitCode = code ?? 1;
