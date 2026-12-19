import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { kimiSessionTurnLedgerPath } from './kimi-native-turn-ledger.ts';
import { kimiWorkspaceWriter, kimiWorkspaceWriterId, openKimiWorkspaceMcp } from './kimi-workspace-mcp.ts';

const idPattern = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function sha(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sameNativePath(left, right) {
  return relative(resolve(left), resolve(right)) === '';
}

function canonicalNativePath(path) {
  return (realpathSync.native ?? realpathSync)(path);
}

function isUncPath(path) {
  return process.platform === 'win32' && /^(?:\\\\|\/\/)/.test(path);
}

function physicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isDirectory() || entry.isSymbolicLink()) return false;
  try {
    return sameNativePath(canonicalNativePath(path), path);
  } catch {
    return false;
  }
}

function readFile(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return;
  let physical = false;
  try {
    physical = sameNativePath(canonicalNativePath(path), path);
  } catch {
    physical = false;
  }
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || !physical)
    throw new Error('Kimi saved workspace binding is unsafe');
  return readFileSync(path, 'utf8');
}

export function selectKimiLegacyAcpHome(input) {
  const legacy = input.legacyStorage?.['kimi-standard-acp'];
  if (!input.nativeSessionId || input.accountMode === 'native') return input.profileHome;
  const sessionExists = (shareDir) => {
    const file = kimiSessionTurnLedgerPath({ shareDir, cwd: input.workspace, sessionId: input.nativeSessionId });
    return physicalDirectory(dirname(dirname(dirname(file))));
  };
  if (input.accountMode === 'oauth' && input.accountHome && sessionExists(input.accountHome)) return input.accountHome;
  if (!legacy || !input.profileOwner?.userId || !input.profileProjectRoot || !input.accountRevision)
    return input.profileHome;
  const { userId, threadId } = input.profileOwner;
  const scope = [userId, 'official.agent-kimi', input.role, input.workspace];
  if (input.accountMode === 'oauth') {
    const parent = join(legacy, sha(scope));
    if (!physicalDirectory(parent)) return input.profileHome;
    const matches = readdirSync(parent).filter((name) => /^run-[a-z0-9]+$/i.test(name))
      .map((name) => join(parent, name)).filter(sessionExists);
    if (matches.length > 1) throw new Error('Kimi OAuth session source is ambiguous');
    return matches[0] ?? input.profileHome;
  }
  const key = sha([
    scope,
    threadId, input.hostSessionId, realpathSync(input.profileProjectRoot), input.accountRevision,
  ]);
  const old = join(legacy, 'session-' + key);
  return physicalDirectory(old) ? old : input.profileHome;
}

export function shouldUseKimiWorkspace(input) {
  const prefs = input.executionPreferences;
  return !input.readOnly && input.accountMode === 'native' && prefs?.workspaceWriteApproval === 'ask_user' &&
    prefs.nativeAuthentication === true && prefs.configurationSource === 'native_tool';
}

export function inspectKimiWorkspace(input, setup) {
  const owner = input.profileOwner;
  if (!shouldUseKimiWorkspace(input) || !owner?.userId || !owner.threadId || !input.profileProjectRoot ||
      !input.accountRevision || !setup.model || input.requiredTools?.some((tool) => tool !== kimiWorkspaceWriter))
    throw new Error('Kimi workspace owner or tools unavailable');
  const { nativeSessionId } = input;
  if (nativeSessionId && !idPattern.test(nativeSessionId)) throw new Error('Kimi workspace ID unavailable');
  const hash = sha([
    owner.userId, owner.threadId, 'official.agent-kimi', input.role, input.profileProjectRoot, input.workspace,
    input.accountRevision, setup.model, input.instructions,
  ]);
  const area = join(input.profileHome, 'workspace-' + hash);
  const legacy = input.legacyStorage?.['kimi-workspace-sessions'];
  let cwd;
  if (nativeSessionId) {
    const aliases = [area, ...(legacy ? [join(legacy, hash)] : [])];
    for (const candidate of aliases) {
      if (!physicalDirectory(candidate)) continue;
      const locator = readFile(join(candidate, nativeSessionId + '.json'));
      if (!locator || !/^carrier-[a-z0-9]+$/i.test(locator)) continue;
      const directory = join(candidate, locator);
      if (!physicalDirectory(directory)) throw new Error('Kimi workspace binding changed');
      cwd = directory;
      break;
    }
    if (!cwd) return;
  }
  const instructions = [
    '---', 'name: agent', 'override: true', 'description: Clowder managed workspace session',
    'tools: ["' + kimiWorkspaceWriterId + '"]', 'subagents: []', '---', input.instructions, '',
  ].join('\n');
  if (cwd && readFile(join(cwd, '.kimi-code', 'agents', 'agent.md')) !== instructions)
    throw new Error('Kimi workspace role changed');
  return { area, cwd, instructions };
}

export async function writeKimiWorkspaceFile({ path, content }, { workspace, signal, approve, effectGuard }) {
  signal.throwIfAborted();
  if (typeof path !== 'string' || typeof content !== 'string' || path.split(/[\\/]/).some((part) =>
    !part || part.startsWith('.') || /[<>:"|?*\u0000-\u001f]|[ .]$/.test(part) || reserved.test(part),
  )) throw new Error('Expected an ordinary workspace-relative file path');
  const outsideMessage = 'Kimi file is outside the admitted workspace';
  const admittedRoot = (errorMessage) => {
    if (typeof workspace !== 'string' || !workspace || !isAbsolute(workspace) || isUncPath(workspace) ||
        !physicalDirectory(workspace))
      throw new Error(errorMessage);
    try {
      return canonicalNativePath(workspace);
    } catch {
      throw new Error(errorMessage);
    }
  };
  const assertBoundary = (expectedRoot, errorMessage) => {
    const root = admittedRoot(errorMessage);
    if (!sameNativePath(root, expectedRoot)) throw new Error(errorMessage);
    const target = resolve(workspace, path);
    const parent = dirname(target);
    if (!physicalDirectory(parent)) throw new Error(errorMessage);
    let canonicalParent;
    try {
      canonicalParent = canonicalNativePath(parent);
    } catch {
      throw new Error(errorMessage);
    }
    const from = relative(root, canonicalParent);
    if (from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from)) throw new Error(errorMessage);
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(errorMessage);
    return { target, parent };
  };
  const canonicalRoot = admittedRoot(outsideMessage);
  const { target, parent } = assertBoundary(canonicalRoot, outsideMessage);
  if (
      effectGuard({ cwd: workspace, tool_name: 'Write', tool_input: { file_path: target, content } }).decision !== 'allow')
    throw new Error(outsideMessage);
  if (JSON.stringify({ target, content }, null, 2).length > 8000)
    throw new Error('Kimi file must fit in one approval');
  if (!(await approve({ target, content }))) return false;
  signal.throwIfAborted();
  const current = assertBoundary(canonicalRoot, 'Kimi file target changed before write');
  if (!sameNativePath(current.target, target) || !sameNativePath(current.parent, parent))
    throw new Error('Kimi file target changed before write');
  writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
  return true;
}

export async function openKimiWorkspaceCarrier(input, setup) {
  const saved = inspectKimiWorkspace(input, setup);
  if (!saved || !input.approvalBridgeFile || !input.effectGuard) throw new Error('Kimi workspace approval unavailable');
  let { cwd } = saved;
  if (!cwd) {
    mkdirSync(saved.area, { recursive: true, mode: 0o700 });
    if (!physicalDirectory(saved.area)) throw new Error('Kimi workspace profile changed');
    cwd = mkdtempSync(join(saved.area, 'carrier-'));
    execFileSync('git', ['-c', 'core.longpaths=true', 'init', '--quiet', '--template=', cwd], {
      cwd, windowsHide: true, stdio: 'ignore',
    });
    const agents = join(cwd, '.kimi-code', 'agents');
    mkdirSync(agents, { recursive: true, mode: 0o700 });
    writeFileSync(join(agents, 'agent.md'), saved.instructions, { flag: 'wx', mode: 0o600 });
  }
  const { url, token } = JSON.parse(readFile(input.approvalBridgeFile));
  const { decideNativeHookPayload } = await import(pathToFileURL(input.effectGuard).href);
  let id = input.nativeSessionId;
  const running = new AbortController();
  const mcp = await openKimiWorkspaceMcp(async (data) => {
    if (!id || running.signal.aborted) throw new Error('Kimi workspace turn is inactive');
    return writeKimiWorkspaceFile(data, {
      workspace: input.workspace, signal: running.signal, effectGuard: decideNativeHookPayload,
      async approve(args) {
        const response = await fetch(url, {
          method: 'POST',
          signal: AbortSignal.any([running.signal, AbortSignal.timeout(120_000)]),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, conversationId: id, toolName: kimiWorkspaceWriter, cwd: input.workspace, args }),
        });
        return response.ok && (await response.json()).approved === true;
      },
    });
  });
  return {
    ...mcp, cwd, shareDir: setup.defaultHome, instructions: saved.instructions,
    permission(_requestId, request) {
      const choice = request.sessionId === id && request.options?.find(({ kind }) => kind === 'allow_once');
      return choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' };
    },
    bind(nativeId) {
      if (!idPattern.test(nativeId)) throw new Error('Kimi workspace ID unavailable');
      writeFileSync(join(saved.area, nativeId + '.json'), relative(saved.area, cwd), { flag: 'wx', mode: 0o600 });
      id = nativeId;
    },
    close() {
      running.abort();
      mcp.close();
    },
  };
}
