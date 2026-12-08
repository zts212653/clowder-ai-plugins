import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { nativeId } from '../print-profile.mjs';

const execute = promisify(execFile);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

export function sdkTranscriptPath(home, workspace, id) {
  let project = workspace.replace(/[^a-zA-Z0-9]/g, '-');
  if (project.length > 200) {
    let hash = 0;
    for (let index = 0; index < workspace.length; index++)
      hash = (31 * hash + workspace.charCodeAt(index)) | 0;
    project = project.slice(0, 200) + '-' + Math.abs(hash).toString(36);
  }
  return join(home, 'projects', project, id + '.jsonl');
}

async function physicalFile(path) {
  const file = await lstat(path, { bigint: true }).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (file && (!file.isFile() || !samePath(await realpath(path), path))) throw new Error('Claude profile file redirects');
  return file;
}

async function generation(path) {
  const file = await physicalFile(path);
  return file && digest([file.dev, file.ino, file.birthtimeNs, file.ctimeNs, file.mtimeNs, file.size].map(String));
}

async function verifyWorkspaceAuth(workspace) {
  const settingsRoots = new Set([workspace]);
  try {
    const { stdout } = await execute('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      cwd: workspace, encoding: 'utf8', timeout: 3000, maxBuffer: 8192,
    });
    const [project, commonDir] = stdout.trim().split(/\r?\n/);
    if (project) settingsRoots.add(await realpath(project));
    if (commonDir && basename(commonDir) === '.git') settingsRoots.add(await realpath(dirname(commonDir)));
  } catch (error) {
    if (!/not a git repository/i.test(error.stderr ?? '')) throw error;
  }
  for (const root of settingsRoots) {
    for (const name of ['settings.json', 'settings.local.json']) {
      const path = join(root, '.claude', name);
      if (!await physicalFile(path)) continue;
      const settings = JSON.parse(await readFile(path, 'utf8'));
      if (settings?.apiKeyHelper || Object.keys(settings?.env ?? {}).some((key) =>
        /^(?:ANTHROPIC_|CLAUDE_CODE_(?:.*(?:AUTH|API_KEY)|USE_|PROVIDER_MANAGED_BY_HOST|HOST_AUTH_ENV_VAR))/.test(key)))
        throw new Error('Claude workspace settings select a different authentication source');
    }
  }
}

export async function prepareNativeProfileSession(launch, env) {
  const profile = launch.existingProfile;
  const loginPath = join(profile.path, '.credentials.json');
  const settingsPath = join(profile.path, 'settings.json');
  const login = await generation(loginPath);
  const method = login ? 'claude.ai' : 'oauth_token';
  const sources = launch.readOnly ? '' : profile.policy === 'user,project,local' ? profile.policy : 'user';
  let currentGeneration = login;
  if (!currentGeneration && !launch.readOnly) {
    const user = await generation(settingsPath);
    if (!user) throw new Error('Claude native profile has no stored login');
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    const token = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
    if (typeof token !== 'string' || !token.trim()) throw new Error('Claude user settings have no subscription login');
    if (sources === 'user,project,local') await verifyWorkspaceAuth(launch.workspace);
    const [project, local] = await Promise.all(
      ['settings.json', 'settings.local.json'].map((name) => generation(join(launch.workspace, '.claude', name))),
    );
    currentGeneration = digest(['settings:user', user, project, local]);
  }
  if (!currentGeneration) throw new Error('Claude native profile has no stored login');
  const receipt = (id) => digest([
    'claude-native-profile-v1', profile.owner, profile.thread, launch.role, profile.durableSession,
    profile.project.toLowerCase(), launch.workspace.toLowerCase(),
    ...(profile.lockedWorkspace ? [profile.lockedWorkspace.volume, profile.lockedWorkspace.file] : []),
    ...(profile.lockedProject ? [profile.lockedProject.volume, profile.lockedProject.file] : []),
    profile.path.toLowerCase(), currentGeneration, id.toLowerCase(),
  ]);
  const locateReceipt = (id) => join(profile.ownership, receipt(id));
  const resume = launch.nativeSessionId;
  if (resume && (!nativeId.test(resume) ||
    !await physicalFile(sdkTranscriptPath(profile.path, launch.workspace, resume)) ||
    !await physicalFile(locateReceipt(resume)) ||
    await readFile(locateReceipt(resume), 'utf8') !== receipt(resume)))
    throw new Error('Claude native history ownership is unavailable');

  return {
    sources,
    async authenticate() {
      const { stdout } = await execute(launch.command, [...launch.args, '--setting-sources=' + sources, 'auth', 'status'], {
        cwd: launch.workspace, env, windowsHide: true, timeout: 8000, maxBuffer: 8192,
      });
      const status = JSON.parse(stdout);
      if (status.loggedIn !== true || status.apiProvider !== 'firstParty' || status.authMethod !== method ||
          typeof status.configDirectory !== 'string' || !samePath(status.configDirectory, profile.path))
        throw new Error('Claude native login could not be confirmed');
    },
    async bind(id) {
      if (resume || !nativeId.test(id)) return;
      const proof = receipt(id);
      const path = locateReceipt(id);
      await writeFile(path, proof, { flag: 'wx', mode: 0o600 }).catch(async (error) => {
        if (error.code !== 'EEXIST' || !await physicalFile(path) || await readFile(path, 'utf8') !== proof) throw error;
      });
    },
  };
}

export async function stageNativeSdkOptions(launch) {
  const permissionMode = launch.readOnly ? 'plan' : 'bypassPermissions';
  const mcpServers = launch.readOnly ? {} : (launch.mcpConfiguration?.mcpServers ?? {});
  const names = Object.keys(mcpServers).sort();
  let mcpConfigPath;
  if (names.length) {
    mcpConfigPath = join(launch.runHome, 'mcp.json');
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers }), { flag: 'wx', mode: 0o600 });
  }
  const settingsPath = join(launch.runHome, 'settings.json');
  const settings = launch.readOnly ? { disableAllHooks: true } : JSON.parse(launch.settingsDocument ?? '{}');
  if (!launch.readOnly) {
    if (!launch.secretHook) throw new Error('Claude native secret hook is unavailable');
    const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const hook = {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: quote(process.execPath) + ' ' + quote(launch.secretHook), timeout: 8 }],
    };
    settings.disableAllHooks = false;
    settings.hooks = {
      ...settings.hooks,
      PreToolUse: [...(Array.isArray(settings.hooks?.PreToolUse) ? settings.hooks.PreToolUse : []), hook],
      PostToolUse: [...(Array.isArray(settings.hooks?.PostToolUse) ? settings.hooks.PostToolUse : []), hook],
    };
  }
  await writeFile(settingsPath, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
  return {
    profileProof: randomBytes(32).toString('hex'), permissionMode,
    mcpEnabled: names.length > 0, mcpServerNames: names, mcpConfigPath, settingsPath,
  };
}
