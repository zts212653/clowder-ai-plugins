import { lstat, opendir, readdir, readFile, realpath, statfs } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export interface Source {
  path: string;
  category: string;
  threadId?: string;
  session?: { threadId: string; catId: string; sessionId: string };
  optional?: boolean;
}

export interface Sources {
  threads: { id: string; title: string | null; projectPath?: string }[];
  roots: Source[];
  files: Source[];
  nativeSessions: { id: string; threadId: string }[];
  omissions: { path: string; reason: string; count: number }[];
}

export interface StorageFile {
  path: string;
  volume: string;
  category: string;
  threadIds: string[];
  logicalBytes: number;
  allocatedBytes: number | null;
  modifiedAt: number;
  sourcePath?: string;
  session?: Source['session'];
  duplicateOf?: string;
  worktreePath?: string;
}

interface Volume {
  volume: string;
  fileCount: number;
  uniqueFiles: number;
  logicalBytes: number;
  allocatedBytes: number | null;
  knownAllocatedBytes: number;
  unmeasuredFiles: number;
}

const onWindows = process.platform === 'win32';
const pathKey = (path: string) => (onWindows ? resolve(path).toLowerCase() : resolve(path));
const volumeOf = (path: string) => (onWindows ? parse(path).root.toUpperCase() : parse(path).root);
const nativeRolloutId = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\.jsonl(?:\.(?:zst|zstd))?$)/i;

function unreadableReason(code: unknown) {
  if (code === 'ENOENT') return 'missing';
  if (code === 'EPERM' || code === 'EACCES') return 'permission-denied';
  if (code === 'EBUSY') return 'file-busy';
  return 'unreadable';
}

async function gitRecord(path: string) {
  const file = await lstat(path).catch(() => undefined);
  if (!file?.isFile() || file.size > 4096) return;
  return readFile(path, 'utf8').then((text) => text.replace(/\r?\n$/, ''), () => undefined);
}

async function linkedWorktreesWithin(root: string) {
  const registry = join(root, '.git', 'worktrees');
  const canonical = await realpath(registry).catch(() => undefined);
  if (!canonical || pathKey(canonical) !== pathKey(registry)) return [];
  const entries = await readdir(registry, { withFileTypes: true }).catch(() => []);
  const checkouts: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const registration = join(registry, entry.name);
    const pointer = await gitRecord(join(registration, 'gitdir'));
    if (!pointer) continue;
    const marker = resolve(registration, pointer);
    const checkout = dirname(marker);
    const within = relative(root, checkout);
    if (basename(marker) !== '.git' || !within || isAbsolute(within) || within === '..' || within.startsWith('..' + sep))
      continue;
    const canonicalCheckout = await realpath(checkout).catch(() => undefined);
    if (!canonicalCheckout || pathKey(canonicalCheckout) !== pathKey(checkout)) continue;
    const backPointer = await gitRecord(marker);
    if (backPointer?.startsWith('gitdir: ') && pathKey(resolve(checkout, backPointer.slice(8))) === pathKey(registration))
      checkouts.push(checkout);
  }
  return checkouts;
}

export interface StorageProgress {
  phase: 'enumerating' | 'finalizing';
  rootsDone: number;
  rootsTotal: number;
  filesSeen: number;
}

export async function scanStorage(
  sources: Sources,
  signal: AbortSignal,
  onProgress?: (progress: StorageProgress) => void,
) {
  const results = new Map<string, StorageFile>();
  let rootsDone = 0;
  let rootsTotal = 0;
  const report = (phase: StorageProgress['phase']) =>
    onProgress?.({ phase, rootsDone, rootsTotal, filesSeen: results.size });
  const directories = new Set<string>();
  const identities = new Map<string, StorageFile[]>();
  const rootsByPath = indexSources(sources.roots);
  const filesByPath = indexSources(sources.files);
  const worktreeRoots = new Map(
    sources.roots
      .filter((root) => root.category === 'worktree' && isAbsolute(root.path) && rootsByPath.has(pathKey(root.path)))
      .map((root) => [pathKey(root.path), resolve(root.path)]),
  );
  // A registered main checkout can already contain linked checkouts. Read the
  // Git registry to split their totals while keeping the scan inside that root.
  const linked = await Promise.all([...worktreeRoots.values()].map(linkedWorktreesWithin));
  signal.throwIfAborted();
  for (const checkout of linked.flat()) worktreeRoots.set(pathKey(checkout), checkout);
  const native = new Map<string, Set<string>>();
  const omissions = new Map(sources.omissions.map((row) => [row.reason + '\n' + row.path, { ...row }]));

  for (const { id, threadId } of sources.nativeSessions) {
    const owners = native.get(id) ?? new Set<string>();
    owners.add(threadId);
    native.set(id, owners);
  }

  function omit(path: string, reason: string) {
    const key = reason + '\n' + path;
    const current = omissions.get(key);
    if (current) current.count += 1;
    else omissions.set(key, { path, reason, count: 1 });
  }

  function ownersFor(path: string, category: string, inherited: readonly string[]) {
    const owners = new Set([...inherited, ...(filesByPath.get(pathKey(path))?.owners ?? [])]);
    if (category === 'native-session' || category === 'attachment') {
      const candidates = path.split(sep);
      const filename = basename(path);
      candidates.push(filename.replace(/\.(?:jsonl(?:\.(?:zst|zstd))?|json)$/i, ''));
      const matches = filename.match(nativeRolloutId);
      if (matches) candidates.push(matches[0]);
      // Kimi stores sessions as `session_<uuid>` directories while the chain may
      // record only `<uuid>` (or the reverse). Match both spellings.
      for (const candidate of candidates.slice()) {
        if (candidate.startsWith('session_')) candidates.push(candidate.slice(8));
        else if (candidate.length > 0) candidates.push('session_' + candidate);
      }
      for (const candidate of candidates) {
        for (const id of native.get(candidate) ?? []) owners.add(id);
      }
    }
    return [...owners].sort();
  }

  async function walk(
    path: string,
    category: string,
    inherited: readonly string[],
    parentWorktree?: string,
    device?: bigint,
    directFile = false,
    optional = false,
    scope?: Source,
  ): Promise<void> {
    signal.throwIfAborted();
    const key = pathKey(path);
    const stats = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (!optional || error.code !== 'ENOENT') omit(path, unreadableReason(error.code));
      return undefined;
    });
    if (!stats) return;
    if (stats.isSymbolicLink() || (device !== undefined && stats.dev !== device)) {
      omit(path, 'link-or-mount');
      return;
    }
    if (device === undefined) {
      const canonical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        omit(path, unreadableReason(error.code));
        return undefined;
      });
      if (!canonical) return;
      if (pathKey(canonical) !== key) {
        omit(path, 'link-or-mount');
        return;
      }
    }

    const specific = rootsByPath.get(key);
    const source = specific?.source ?? scope;
    const owners = specific ? [...new Set([...inherited, ...specific.owners])] : inherited;
    const location = specific?.source.category ?? category;
    const worktreePath = worktreeRoots.get(key) ?? parentWorktree;
    if (stats.isDirectory() && !directFile) {
      if (directories.has(key)) return;
      directories.add(key);
      const entries = await opendir(path).catch((error: NodeJS.ErrnoException) => {
        omit(path, unreadableReason(error.code));
        return undefined;
      });
      if (!entries) return;
      try {
        for await (const entry of entries) {
          const child = join(path, entry.name);
          if (worktreePath && entry.name === '.git') continue;
          if (entry.isSymbolicLink()) omit(child, 'link-or-mount');
          else await walk(child, location, owners, worktreePath, stats.dev, false, false, source);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error) || !('code' in error)) throw error;
        omit(path, unreadableReason(error.code));
      }
      return;
    }
    if (!stats.isFile()) {
      omit(path, 'not-regular-file');
      return;
    }
    const categoryForFile = filesByPath.get(key)?.source.category ?? location;
    const threadIds = ownersFor(path, categoryForFile, owners);
    const previous = results.get(key);
    if (previous) {
      previous.threadIds = [...new Set([...previous.threadIds, ...threadIds])].sort();
      return;
    }

    const volume = volumeOf(path);
    const logicalBytes = safeBytes(stats.size);
    if (logicalBytes === null) {
      omit(path, 'size-out-of-range');
      return;
    }
    const allocatedBytes = typeof stats.blocks === 'bigint' ? safeBytes(stats.blocks * 512n) : null;
    const row: StorageFile = {
      path, volume, category: categoryForFile, threadIds, logicalBytes, allocatedBytes, modifiedAt: Number(stats.mtimeMs),
      ...(source ? { sourcePath: source.path } : {}),
      ...(categoryForFile === 'transcript' && source?.session ? { session: source.session } : {}),
      ...(worktreePath ? { worktreePath } : {}),
    };
    if (stats.nlink > 1n && stats.ino !== 0n && stats.dev !== 0n) {
      const identity = String(stats.dev) + ':' + String(stats.ino);
      const paths = identities.get(identity);
      if (paths) paths.push(row);
      else identities.set(identity, [row]);
    }
    results.set(key, row);
    if (results.size % 256 === 0) report('enumerating');
  }

  const roots = [...rootsByPath.values()].sort((a, b) => a.source.path.length - b.source.path.length);
  rootsTotal = roots.length + (filesByPath.size ? 1 : 0);
  report('enumerating');
  for (const { source } of roots) {
    if (!directories.has(pathKey(source.path)))
      await walk(source.path, source.category, [], undefined, undefined, false, source.optional);
    rootsDone += 1;
    report('enumerating');
  }
  for (const { source } of filesByPath.values()) {
    if (results.has(pathKey(source.path))) continue;
    let parent = dirname(source.path);
    while (!worktreeRoots.has(pathKey(parent)) && dirname(parent) !== parent) parent = dirname(parent);
    const worktree = worktreeRoots.get(pathKey(parent));
    await walk(source.path, source.category, [], worktree, undefined, true, source.optional);
  }

  rootsDone = rootsTotal;
  report('finalizing');
  for (const paths of identities.values()) {
    const [first, second] = paths;
    if (!first || !second) continue;
    const primary = paths.find((row) => row.category === 'work' || row.category === 'attachment')
      ?? paths.find((row) => row.category === 'transcript') ?? first;
    primary.threadIds = [...new Set(paths.flatMap((row) => row.threadIds))].sort();
    const segments = new Set(paths.flatMap((row) => row.session ? [JSON.stringify(row.session)] : []));
    if (segments.size > 1) delete primary.session;
    for (const row of paths) {
      if (row !== primary) row.duplicateOf = primary.path;
    }
  }
  const files = [...results.values()].sort(
    (a, b) =>
      (b.allocatedBytes ?? -1) - (a.allocatedBytes ?? -1) ||
      b.logicalBytes - a.logicalBytes ||
      a.path.localeCompare(b.path),
  );
  const volumes = await Promise.all(summarize(files).map(async (usage) => {
    const stats = await statfs(usage.volume, { bigint: true }).catch(() => undefined);
    return {
      ...usage,
      totalBytes: stats ? safeBytes(stats.blocks * stats.bsize) : null,
      freeBytes: stats ? safeBytes(stats.bavail * stats.bsize) : null,
    };
  }));
  const categories = new Map<string, StorageFile[]>();
  for (const file of files) {
    const group = categories.get(file.category) ?? [];
    group.push(file);
    categories.set(file.category, group);
  }
  return {
    scannedAt: new Date().toISOString(),
    files,
    volumes,
    categories: [...categories].map(([category, items]) => {
      const usage = summarize(items.filter((row) => !row.duplicateOf));
      return { category,
        fileCount: items.length,
        uniqueFiles: usage.reduce((total, row) => total + row.uniqueFiles, 0),
        logicalBytes: usage.reduce((total, row) => total + row.logicalBytes, 0),
        knownAllocatedBytes: usage.reduce((total, row) => total + row.knownAllocatedBytes, 0),
        unmeasuredFiles: usage.reduce((total, row) => total + row.unmeasuredFiles, 0),
        allocatedBytes: usage.every((row) => row.allocatedBytes !== null)
          ? usage.reduce((total, row) => total + (row.allocatedBytes ?? 0), 0)
          : null,
      };
    }),
    roots: roots.slice(0, 100).map(({ source }) => source),
    rootCount: roots.length,
    threads: sources.threads,
    omissions: [...omissions.values()],
  };
}

export type StorageResult = Awaited<ReturnType<typeof scanStorage>>;

function indexSources(sources: Source[]) {
  const rows = new Map<string, { source: Source; owners: Set<string> }>();
  for (const source of sources) {
    if (!isAbsolute(source.path) || pathKey(source.path) === pathKey(parse(source.path).root)) continue;
    const key = pathKey(source.path);
    const entry = rows.get(key) ?? { source: { ...source, path: resolve(source.path) }, owners: new Set<string>() };
    if (source.threadId) entry.owners.add(source.threadId);
    rows.set(key, entry);
  }
  return rows;
}

function safeBytes(value: bigint) {
  return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

export function summarize(files: readonly StorageFile[]) {
  const volumes = new Map<string, Volume>();
  const seen = new Set<string>();
  for (const file of files) {
    const volume = volumes.get(file.volume) ?? {
      volume: file.volume, fileCount: 0, uniqueFiles: 0, logicalBytes: 0, allocatedBytes: 0, unmeasuredFiles: 0,
      knownAllocatedBytes: 0,
    };
    volumes.set(volume.volume, volume);
    volume.fileCount += 1;
    const identity = file.duplicateOf ?? file.path;
    if (seen.has(identity)) continue;
    seen.add(identity);
    volume.uniqueFiles += 1;
    volume.logicalBytes += file.logicalBytes;
    if (file.allocatedBytes === null) {
      volume.unmeasuredFiles += 1;
      volume.allocatedBytes = null;
    } else {
      volume.knownAllocatedBytes += file.allocatedBytes;
      if (volume.allocatedBytes !== null) volume.allocatedBytes += file.allocatedBytes;
    }
  }
  return [...volumes.values()].sort((a, b) => b.logicalBytes - a.logicalBytes || a.volume.localeCompare(b.volume));
}
