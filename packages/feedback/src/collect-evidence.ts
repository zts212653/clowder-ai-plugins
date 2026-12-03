import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const tailBytes = 128 * 1024;

async function readBytes(file: FileHandle, length: number, offset: number) {
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await file.read(bytes, 0, length, offset);
  return bytes.subarray(0, bytesRead);
}

async function readDesktopArchives(root: string, entries: Dirent[], cutoff: number, remaining: number) {
  const candidates = entries.flatMap(entry => {
    const match = entry.isFile()
      ? /^desktop\.log\.([1-9]\d{0,14})\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.log$/.exec(entry.name) : null;
    return match ? [{ name: entry.name, sequence: Number(match[1]), id: match[2] }] : [];
  }).sort((a, b) => b.sequence - a.sequence);
  const parts: Buffer[] = [];
  for (const entry of candidates) {
    if (!remaining) break;
    const path = join(root, entry.name);
    const info = await lstat(path);
    if (!info.isFile() || info.mtimeMs < cutoff || !info.size) continue;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      // Match the writer's first record and charge even rejected header probes to the desktop budget.
      const head = await readBytes(file, Math.min(128, remaining, info.size), 0);
      remaining -= head.length;
      const marker = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\] \[desktop\] Managed desktop\.log segment ([0-9a-f-]+)\n/.exec(head.toString('utf8'));
      if (!marker || marker[2] !== entry.id || !Number.isFinite(Date.parse(marker[1]!))) continue;
      const length = Math.min(remaining, info.size - head.length);
      const offset = info.size - length;
      const tail = await readBytes(file, length, offset);
      remaining -= tail.length;
      parts.push(offset === head.length ? Buffer.concat([head, tail]) : tail);
    } finally { await file.close(); }
  }
  return parts.reverse();
}

/** Two recent log sources per root, at most 128 KiB each. The desktop
 * service's active and managed archive segments share one source and byte budget. */
export async function collectEvidence(root: string, now = Date.now(), projectRoot?: string, filenames?: readonly string[]) {
  const directory = await realpath(root);
  if (projectRoot) {
    const within = relative(await realpath(projectRoot), directory);
    if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error('Project log directory is outside the selected project');
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const activeFiles = entries.filter(entry => entry.isFile() && (filenames ? filenames.includes(entry.name) : /\.log$/.test(entry.name)));
  const cutoff = now - 900_000;
  const files = (await Promise.all(activeFiles.map(async ({ name }) => {
    const path = join(directory, name);
    return { name, path, info: await stat(path) };
  }))).filter(file => file.info.mtimeMs >= cutoff);
  const samples = await Promise.all(files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs).slice(0, 2)
    .map(async file => {
      const size = Math.min(file.info.size, tailBytes);
      const handle = await open(file.path, 'r');
      try {
        return { name: file.name, bytes: await readBytes(handle, size, file.info.size - size) };
      } finally { await handle.close(); }
    }));
  const desktopIndex = samples.findIndex(sample => sample.name === 'desktop.log');
  const remaining = tailBytes - (samples[desktopIndex]?.bytes.length ?? 0);
  const archives = filenames?.includes('desktop.log') && remaining && (desktopIndex >= 0 || samples.length < 2)
    ? await readDesktopArchives(directory, entries, cutoff, remaining) : [];
  const segments: Buffer[] = samples.map(sample => sample.bytes);
  segments.splice(desktopIndex < 0 ? segments.length : desktopIndex, 0, ...archives);
  const records = segments.flatMap(bytes => bytes.toString('utf8').split('\n').flatMap(line => {
    if (!line.trim()) return [];
    if (!line.trimStart().startsWith('{')) {
      const timestamp = /^\[(?:main )?(\d{4}-\d{2}-\d{2}T[^\]]+)\]/.exec(line);
      const time = timestamp ? Date.parse(timestamp[1]!) : undefined;
      if (time !== undefined && (time < cutoff || time > now)) return [];
      if (filenames && (!timestamp || /\[(?:api|web|redis)\]\s+(?:env|cwd|spawn):/i.test(line))) return [];
      return /error|warn|fail|timeout|exited early|错误|失败|超时/i.test(line) ? [line.slice(0, 1000)] : [];
    }
    try {
      const row = JSON.parse(line) as { time?: number | string; level?: number; msg?: string; code?: string; err?: { code?: string; type?: string } };
      const time = typeof row.time === 'number' ? row.time : Date.parse(row.time ?? '');
      return time >= cutoff && time <= now && Number(row.level) >= 40
        ? [JSON.stringify({ time: new Date(time).toISOString(), level: row.level, message: String(row.msg ?? '').slice(0, 1000), code: row.code ?? row.err?.code, errorType: row.err?.type })] : [];
    } catch { return []; } // Ignore incomplete or malformed JSON log records.
  }));
  return records.slice(-48).join('\n').slice(0, 32_000) || '时间窗内没有匹配日志；不代表没有发生错误。';
}
