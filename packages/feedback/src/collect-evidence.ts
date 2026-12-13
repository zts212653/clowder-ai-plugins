import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { summarizeEvidence } from './evidence-summary.js';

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
  let truncated = false;
  for (const entry of candidates) {
    if (!remaining) { truncated = true; break; }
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
      truncated ||= offset > head.length;
      parts.push(offset === head.length ? Buffer.concat([head, tail]) : tail);
    } finally { await file.close(); }
  }
  return { parts: parts.reverse(), truncated };
}

const tripwireName = /^event-loop-tripwire\.\d{4}-\d{2}-\d{2}\.ndjson$/;

/** At most two 128 KiB tails per root. The active desktop log and its
 * verified segments share a single budget. Only the API owns tripwire reports. */
export async function collectEvidence(
  root: string, now = Date.now(), projectRoot?: string, filenames?: readonly string[],
  { windowMs = 30 * 60_000, maxBytes = 24 * 1024 }: { windowMs?: number; maxBytes?: number } = {},
) {
  const directory = await realpath(root);
  if (projectRoot) {
    const within = relative(await realpath(projectRoot), directory);
    if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error('Project log directory is outside the selected project');
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const activeFiles = entries.filter(entry => entry.isFile() && (filenames
    ? filenames.includes(entry.name) : /\.log$/.test(entry.name) || (!projectRoot && tripwireName.test(entry.name))));
  const cutoff = now - windowMs;
  const files = (await Promise.all(activeFiles.map(async ({ name }) => {
    const path = join(directory, name);
    return { name, path, info: await lstat(path) };
  }))).filter(file => file.info.isFile() && file.info.mtimeMs >= cutoff && file.info.size)
    .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  // Keep the request stream even when two daily tripwire files straddle midnight.
  const logs = files.filter(file => !tripwireName.test(file.name));
  const tripwires = files.filter(file => tripwireName.test(file.name));
  const selected = logs.length && tripwires.length ? [logs[0]!, tripwires[0]!] : files.slice(0, 2);
  const samples = await Promise.all(selected.map(async (file, index) => {
    const size = Math.min(file.info.size, tailBytes);
    const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const source = filenames ? file.name : tripwireName.test(file.name) ? 'tripwire' : projectRoot ? 'project' : 'api';
      // Do not include owner-chosen project names in materials sent to a member.
      const name = filenames || source === 'tripwire' || file.name === 'api.log' ? file.name : `${source}-${index + 1}.log`;
      return { source, name, bytes: await readBytes(handle, size, file.info.size - size) };
    } finally { await handle.close(); }
  }));
  const desktop = samples.find(sample => sample.source === 'desktop.log');
  const remaining = tailBytes - (desktop?.bytes.length ?? 0);
  const archives = filenames?.includes('desktop.log') && remaining && (desktop || samples.length < 2)
    ? await readDesktopArchives(directory, entries, cutoff, remaining) : { parts: [], truncated: false };
  const segments = [
    ...archives.parts.map(bytes => ({ source: 'desktop.log', name:'desktop.log (归档)', bytes })),
    ...samples.filter(sample => sample.source === 'tripwire' || sample === desktop),
    ...samples.filter(sample => sample.source !== 'tripwire' && sample !== desktop),
  ];
  const tailCut = archives.truncated || files.length > selected.length || selected.some(file => file.info.size > tailBytes);
  return summarizeEvidence(segments, cutoff, now, maxBytes, tailCut);
}
