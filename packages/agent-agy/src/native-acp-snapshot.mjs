import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { validateAgyAcpRecoverySnapshot } from './native-cli/agy-acp-snapshot-validation.ts';
import { isNativeLink } from './native-cli/path-links.ts';

const nativeUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function contains(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function gitCommonDir(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    const marker = join(dir, '.git');
    try {
      const stat = lstatSync(marker);
      const git = stat.isDirectory() ? marker
        : /^gitdir:\s*(.+)/.exec(readFileSync(marker, 'utf8'))?.[1]?.trim();
      if (git) {
        const path = resolve(dir, git);
        const common = join(path, 'commondir');
        return realpathSync(existsSync(common) ? resolve(path, readFileSync(common, 'utf8').trim()) : path);
      }
    } catch { /* Continue looking for the authoritative repository boundary. */ }
    if (dirname(dir) === dir) return undefined;
  }
}

export function acceptsAgyAcpResume(input, saved) {
  if (saved.workspaceRoot === input.workspace) return true;
  try {
    const prior = realpathSync(saved.workspaceRoot);
    const policy = input.profileSettings;
    if (contains(input.profileHome, prior) || contains(prior, input.profileHome)) return false;
    if (!policy['agyProfile.autoApprove'] && !policy['agyProfile.trustedWorkspaces']?.some((path) =>
      isAbsolute(path) && existsSync(path) && realpathSync(path) === prior)) return false;
    if (contains(prior, input.workspace) || contains(input.workspace, prior)) return true;
    const git = gitCommonDir(prior);
    return Boolean(git && git === gitCommonDir(input.workspace));
  } catch { return false; }
}

export async function restoreAgyAcpSnapshot(input, binding) {
  const id = input.nativeSessionId;
  const legacy = input.legacyHistoryDirectory;
  if (!legacy || !binding || !nativeUuid.test(id) || binding.agentName !== 'cat-cafe-' + input.role) return;
  const fileName = id + '.db';
  const source = join(legacy, 'conversations', fileName);
  if (!existsSync(source)) return;
  if (!lstatSync(source).isFile() || realpathSync(source) !== source)
    throw new Error('Antigravity ACP legacy history is outside its admitted location');
  const session = { catId: input.role, cliSessionId: id, nativeSessionBinding: binding };
  const proof = { session, memberId: input.role, sessionId: id, workspaceRoot: binding.workspaceRoot, profileHome: input.profileHome };
  let parent = input.profileHome;
  for (const segment of ['.gemini', 'antigravity-cli', 'conversations']) {
    parent = join(parent, segment);
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (!entry) mkdirSync(parent, { mode: 0o700 });
    else if (!entry.isDirectory() || isNativeLink(parent, entry)) throw new Error('Antigravity ACP history profile is unsafe');
  }
  const target = join(parent, fileName);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || isNativeLink(target, existing))) throw new Error('Antigravity ACP recovery target is unsafe');
  const snapshot = existing ? target : join(input.runHome, 'legacy-trajectory.db');
  if (!existing) {
    const original = new DatabaseSync(source, { readOnly: true });
    try {
      await backup(original, snapshot);
    } finally {
      original.close();
    }
    chmodSync(snapshot, 0o600);
    const standalone = new DatabaseSync(snapshot);
    try {
      if (standalone.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete')
        throw new Error('Antigravity ACP recovery could not stage a standalone trajectory');
    } finally {
      standalone.close();
    }
  }
  const staged = new DatabaseSync(snapshot, { readOnly: true });
  try {
    validateAgyAcpRecoverySnapshot({ ...proof, database: staged });
  } finally {
    staged.close();
  }
  if (!existing) linkSync(snapshot, target);
}
