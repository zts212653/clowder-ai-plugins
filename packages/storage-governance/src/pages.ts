import { isAbsolute, resolve } from 'node:path';
import { unassignedLabel, type Language } from './language.js';
import { summarize, type StorageFile, type StorageResult } from './scan.js';

const unassigned = '__unknown__';
const worktreeKey = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
type ConversationRow = {
  id: string;
  label: string;
  logicalBytes: number;
  knownAllocatedBytes: number;
  unmeasuredFiles: number;
  fileCount: number;
  children: Map<string, ConversationRow>;
};

function append<K, V>(index: Map<K, V[]>, key: K, row: V) {
  const rows = index.get(key);
  if (rows) rows.push(row);
  else index.set(key, [row]);
}

export function indexStorage(result: StorageResult) {
  const { files, omissions, ...summary } = result;
  const byCategory = new Map<string, StorageFile[]>();
  const byVolume = new Map<string, StorageFile[]>();
  const byThread = new Map<string, StorageFile[]>();
  const byWorktree = new Map<string, StorageFile[]>();
  const bySource = new Map<string, StorageFile[]>();
  const conversations = new Map<string, ConversationRow>();
  const threads = new Map(summary.threads.map((thread) => [thread.id, thread]));
  for (const row of files) {
    append(byCategory, row.category, row);
    append(byVolume, row.volume, row);
    if (row.threadIds.length === 0) append(byThread, unassigned, row);
    else for (const id of row.threadIds) append(byThread, id, row);
    if (row.worktreePath) append(byWorktree, row.worktreePath, row);
    if (row.sourcePath) append(bySource, worktreeKey(row.sourcePath), row);
    if (row.category !== 'transcript' || row.duplicateOf) continue;
    const threadId = row.session?.threadId ?? (row.threadIds.length === 1 ? row.threadIds[0] : undefined) ?? unassigned;
    const thread = threads.get(threadId);
    const project = thread?.projectPath && isAbsolute(thread.projectPath) ? thread.projectPath : undefined;
    // An unknown owner keeps its Chinese label in the saved index; pages relabel it by id in the request language.
    const chain: [string, string][] = [
      [project ? worktreeKey(project) : unassigned, project ?? unassignedLabel('zh', 0)],
      [threadId, thread?.title ?? (threadId === unassigned ? unassignedLabel('zh', 1) : threadId)],
      [row.session?.catId ?? unassigned, row.session?.catId ?? unassignedLabel('zh', 2)],
      [row.session?.sessionId ?? unassigned, row.session?.sessionId ?? unassignedLabel('zh', 3)],
    ];
    let siblings = conversations;
    for (const [id, label] of chain) {
      const group = siblings.get(id) ?? {
        id, label, logicalBytes: 0, knownAllocatedBytes: 0, unmeasuredFiles: 0, fileCount: 0,
        children: new Map<string, ConversationRow>(),
      };
      group.logicalBytes += row.logicalBytes;
      group.knownAllocatedBytes += row.allocatedBytes ?? 0;
      group.unmeasuredFiles += row.allocatedBytes === null ? 1 : 0;
      group.fileCount += 1;
      siblings.set(id, group);
      siblings = group.children;
    }
  }

  const worktrees = [...byWorktree].flatMap(([path, rows]) => {
    const usage = summarize(rows)[0];
    if (!usage) return [];
    const threadIds = new Set<string>();
    for (const row of rows) for (const id of row.threadIds) threadIds.add(id);
    return [{ path, ...usage, threadIds: [...threadIds].sort() }];
  });
  worktrees.sort(
    (a, b) =>
      (b.allocatedBytes ?? -1) - (a.allocatedBytes ?? -1) ||
      b.logicalBytes - a.logicalBytes ||
      a.path.localeCompare(b.path),
  );

  return {
    summary: {
      ...summary,
      omissions: omissions.slice(0, 100),
      omissionCount: omissions.length,
      coverageFailures: omissions.filter(({ reason }) => reason === 'unreadable' || reason === 'work-attribution-unavailable').length,
      worktreeCount: worktrees.length,
    },
    files, worktrees, byVolume, byCategory, byThread, byWorktree, bySource, conversations,
    worktreesByPath: new Map(worktrees.map((row) => [worktreeKey(row.path), row])),
  };
}

export function overviewOf(index: ReturnType<typeof indexStorage>) {
  const { roots, threads, omissions, ...totals } = index.summary;
  let remaining = 60 * 1024 - Buffer.byteLength(JSON.stringify(totals));
  const bounded = <T>(items: T[]) => {
    const included: T[] = [];
    for (const item of items) {
      remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
      if (remaining < 0) break;
      included.push(item);
    }
    return included;
  };
  return { ...totals, roots: bounded(roots), omissions: bounded(omissions), threads: bounded(threads) };
}

export function pageStorage(index: ReturnType<typeof indexStorage>, raw: Record<string, unknown>, language: Language = 'zh') {
  const str = (key: string) => (typeof raw[key] === 'string' ? raw[key].trim() : '');
  const offset = Number(typeof raw.offset === 'number' ? raw.offset : str('offset') || '0');
  const limit = Number(typeof raw.limit === 'number' ? raw.limit : str('limit') || '50');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
    return null;

  const volume = str('volume').toUpperCase();
  const threadId = str('threadId');
  const term = str('query').toLowerCase();
  const sourcePath = str('sourcePath');
  if (str('view') === 'conversations') {
    const project = str('projectId');
    const thread = str('threadId');
    const member = str('catId');
    if ((thread && !project) || (member && !thread)) return null;
    const ancestry = [project, thread, member].filter(Boolean);
    let rows: Map<string, ConversationRow> | undefined = index.conversations;
    for (const id of ancestry) rows = rows?.get(id)?.children;
    const matches = [...(rows?.values() ?? [])]
      .map((row) => row.id === unassigned ? { ...row, label: unassignedLabel(language, ancestry.length) } : row)
      .filter((row) => !term || row.label.toLowerCase().includes(term));
    return {
      state: 'ready', view: 'conversations', scannedAt: index.summary.scannedAt, total: matches.length,
      conversations: matches.slice(offset, offset + limit).map(({ children, ...row }) => ({
        ...row, hasChildren: children.size > 0,
      })),
      ...(offset + limit < matches.length ? { nextOffset: offset + limit } : {}),
    };
  }
  const view = str('view') === 'worktrees' ? 'worktrees' : 'files';
  const root = str('worktreePath');
  const worktree = isAbsolute(root) ? index.worktreesByPath.get(worktreeKey(root)) : undefined;
  const summary = raw.summary === false || raw.summary === 'false'
    ? { scannedAt: index.summary.scannedAt }
    : index.summary;

  if (view === 'worktrees') {
    const matches = index.worktrees.filter((row) =>
      (!volume || row.volume === volume) &&
      (!threadId || (threadId === unassigned ? !row.threadIds.length : row.threadIds.includes(threadId))) &&
      (!term || row.path.toLowerCase().includes(term)),
    );
    return {
      state: 'ready', ...summary, view, worktrees: matches.slice(offset, offset + limit), total: matches.length,
      ...(offset + limit < matches.length ? { nextOffset: offset + limit } : {}),
    };
  }

  const category = root && str('category') === 'worktree' ? '' : str('category');
  const candidates = [
    volume ? index.byVolume.get(volume) ?? [] : null,
    category ? index.byCategory.get(category) ?? [] : null,
    threadId ? index.byThread.get(threadId) ?? [] : null,
    root ? (worktree ? index.byWorktree.get(worktree.path) ?? [] : []) : null,
    sourcePath ? index.bySource.get(worktreeKey(sourcePath)) ?? [] : null,
  ].filter((rows): rows is StorageFile[] => rows !== null);
  const source = candidates.reduce((shortest, rows) => rows.length < shortest.length ? rows : shortest, index.files);
  // A literal prefilter avoids case-folding all paths for searches with few hits.
  // Lowercasing İ expands it to i + combining dot, so include it before checking the exact match.
  const asciiTerm = term && term.length <= 512 && /^[\x00-\x7f]+$/.test(term)
    ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/i/g, '[iİ]'), 'iu')
    : undefined;
  let total = source.length;
  let files = source.slice(offset, offset + limit);
  if (term || candidates.length > 1) {
    total = 0;
    files = [];
    for (const row of source) {
      if ((volume && row.volume !== volume) ||
          (category && row.category !== category) ||
          (threadId && (threadId === unassigned ? row.threadIds.length > 0 : !row.threadIds.includes(threadId))) ||
          (root && row.worktreePath !== worktree?.path) ||
          (sourcePath && (!row.sourcePath || worktreeKey(row.sourcePath) !== worktreeKey(sourcePath))) ||
          (term && ((asciiTerm && !asciiTerm.test(row.path)) || !row.path.toLowerCase().includes(term)))) continue;
      if (total >= offset && files.length < limit) files.push(row);
      total += 1;
      if (raw.count === false && total > offset + limit) {
        return {
          state: 'ready', ...summary, view, files, nextOffset: offset + limit,
          ...(worktree ? { worktree } : {}),
        };
      }
    }
  }
  return {
    state: 'ready', ...summary, view, files, total,
    ...(worktree ? { worktree } : {}),
    ...(offset + limit < total ? { nextOffset: offset + limit } : {}),
  };
}
