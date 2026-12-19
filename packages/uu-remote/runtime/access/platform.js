import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const newId = (kind) => kind + '_' + randomUUID();

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

// Each document is replaced atomically in the plugin's own data directory.
export function writeDocuments(home, documents) {
  for (const { path, value } of documents) {
    if (dirname(path) !== home.dir) throw new Error('Invalid access data path');
    mkdirSync(home.dir, { recursive: true, mode: 0o700 });
    const staging = path + '.' + randomUUID() + '.tmp';
    writeFileSync(staging, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(staging, path);
  }
}

export function onPath(tool) {
  if (tool !== 'ssh' && tool !== 'cloudflared') throw new HttpError(400, '不支持的通道工具');
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, process.platform === 'win32' ? tool + '.exe' : tool);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* try the next PATH directory */
    }
  }
}

export function startChild(tool, args, options) {
  const file = onPath(tool);
  if (!file) throw new HttpError(409, '请先安装 ' + tool + ' 并加入 PATH');
  const env = {};
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'LANG',
    'SSH_AUTH_SOCK',
    'LOCALAPPDATA',
    'APPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (tool === 'cloudflared' && options.home) {
    env.HOME = options.home;
    env.USERPROFILE = options.home;
  }
  const proc = spawn(file, args, {
    env,
    cwd: options.cwd,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  createInterface({ input: proc.stdout }).on('line', (line) => options.onLine?.(line));
  createInterface({ input: proc.stderr }).on('line', (line) => {
    stderr = (stderr + line + '\n').slice(-4096);
  });
  const exited = new Promise((resolve) => {
    proc.once('error', () => resolve({ code: -1, stderr: '启动通道工具失败' }));
    proc.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  const kill = () => proc.kill('SIGKILL');
  return {
    exited,
    kill,
    async stop() {
      proc.kill();
      const timer = setTimeout(kill, 3000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
