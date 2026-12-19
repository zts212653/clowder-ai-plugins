import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 as winPath } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const INSTALL_MARKER = '@@UU_INSTALL@@';
const DETECT_TIMEOUT_MS = 15_000;
const MAX_PROBE_OUTPUT_BYTES = 512 * 1024;
const EXECUTABLE_NAMES = ['GameViewer.exe', 'uuyc.exe'];
const ALLOWED_EXECUTABLE = /^(?:GameViewer|uuyc)\.exe$/i;

const REGISTRY_QUERY_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$keys = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$rows = @()
foreach ($key in $keys) {
  $items = @(Get-ItemProperty -Path $key -ErrorAction SilentlyContinue)
  foreach ($item in $items) {
    $name = [string]$item.DisplayName
    if ($name -match 'UU\s*远程|GameViewer') {
      $rows += [pscustomobject]@{
        version = [string]$item.DisplayVersion
        installLocation = [string]$item.InstallLocation
        uninstallString = [string]$item.UninstallString
        displayIcon = [string]$item.DisplayIcon
      }
    }
  }
}
Write-Output ('${INSTALL_MARKER}' + (@{ entries = $rows } | ConvertTo-Json -Compress -Depth 4))
`;

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function stripQuotes(value) {
  const raw = cleanText(value, 1_000);
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length > 1) return raw.slice(1, -1).trim();
  return raw;
}

/** Extract the executable or directory-bearing part of a registry command string. */
function registryFileReference(value) {
  let raw = cleanText(value, 1_000);
  if (!raw) return '';
  if (raw.startsWith('"')) {
    const end = raw.indexOf('"', 1);
    if (end > 1) raw = raw.slice(1, end);
  } else {
    const comma = raw.indexOf(',');
    if (comma > 0) raw = raw.slice(0, comma);
    const executable = /^(.+?\.exe)(?:\s|$)/i.exec(raw);
    if (executable) raw = executable[1];
  }
  return raw.trim();
}

export function isUuExecutablePath(value) {
  return (
    typeof value === 'string' &&
    winPath.isAbsolute(value) &&
    ALLOWED_EXECUTABLE.test(winPath.basename(value))
  );
}

export function executableCandidatesFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return [];
  const candidates = [];
  const seen = new Set();
  const push = (candidate) => {
    const normalized = winPath.normalize(candidate);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(normalized);
    }
  };
  const addDirectory = (value) => {
    const directory = stripQuotes(value);
    if (!directory || !winPath.isAbsolute(directory)) return;
    for (const name of EXECUTABLE_NAMES) {
      push(winPath.join(directory, name));
      push(winPath.join(directory, 'bin', name));
    }
  };

  for (const raw of [entry.uninstallString, entry.displayIcon]) {
    const file = registryFileReference(raw);
    if (!file) continue;
    if (isUuExecutablePath(file)) push(file);
    if (winPath.isAbsolute(file)) addDirectory(winPath.dirname(file));
  }
  if (entry.installLocation) addDirectory(entry.installLocation);
  return candidates;
}

export function knownUuExecutablePaths(env = process.env) {
  const directories = [
    env.ProgramFiles && winPath.join(env.ProgramFiles, 'GameViewer'),
    env['ProgramFiles(x86)'] && winPath.join(env['ProgramFiles(x86)'], 'GameViewer'),
    env.ProgramFiles && winPath.join(env.ProgramFiles, 'Netease', 'GameViewer'),
    env.LOCALAPPDATA && winPath.join(env.LOCALAPPDATA, 'Programs', 'GameViewer'),
    env.LOCALAPPDATA && winPath.join(env.LOCALAPPDATA, 'GameViewer'),
  ].filter(Boolean);
  const candidates = [];
  const seen = new Set();
  for (const directory of directories) {
    for (const name of EXECUTABLE_NAMES) {
      for (const candidate of [winPath.join(directory, name), winPath.join(directory, 'bin', name)]) {
        const key = candidate.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push(candidate);
        }
      }
    }
  }
  return candidates;
}

export function parseInstallProbeOutput(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith(INSTALL_MARKER));
  const line = lines.at(-1);
  if (!line) throw new Error('UU install probe returned no result');
  const parsed = JSON.parse(line.slice(INSTALL_MARKER.length));
  const rawEntries = parsed?.entries;
  const entries = Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : [];
  return entries
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      version: cleanText(entry.version, 80),
      installLocation: cleanText(entry.installLocation, 1_000),
      uninstallString: cleanText(entry.uninstallString, 1_000),
      displayIcon: cleanText(entry.displayIcon, 1_000),
    }));
}

export async function queryUuUninstallEntries({
  env = process.env,
  execFileImpl = execFileAsync,
} = {}) {
  const powershell = winPath.join(
    env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const { stdout } = await execFileImpl(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', REGISTRY_QUERY_SCRIPT],
    {
      timeout: DETECT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: MAX_PROBE_OUTPUT_BYTES,
    },
  );
  return parseInstallProbeOutput(stdout);
}

/**
 * Find the installed UU Remote desktop executable without starting it.
 * Running state comes from the display probe; this only resolves install facts.
 */
export async function detectUuDesktop({
  platform = process.platform,
  env = process.env,
  fileExists = existsSync,
  queryRegistry,
  execFileImpl,
} = {}) {
  if (platform !== 'win32') {
    return {
      supported: false,
      platform,
      installed: false,
      executable: null,
      version: null,
      queryError: false,
      source: null,
    };
  }

  let entries = [];
  let queryError = false;
  try {
    entries = queryRegistry
      ? await queryRegistry()
      : await queryUuUninstallEntries({ env, ...(execFileImpl ? { execFileImpl } : {}) });
  } catch {
    queryError = true;
  }

  for (const entry of Array.isArray(entries) ? entries : []) {
    for (const candidate of executableCandidatesFromEntry(entry)) {
      if (fileExists(candidate)) {
        return {
          supported: true,
          platform,
          installed: true,
          executable: candidate,
          version: cleanText(entry.version, 80) || null,
          queryError: false,
          source: 'registry',
        };
      }
    }
  }

  for (const candidate of knownUuExecutablePaths(env)) {
    if (fileExists(candidate)) {
      return {
        supported: true,
        platform,
        installed: true,
        executable: candidate,
        version: null,
        queryError: false,
        source: 'known-path',
      };
    }
  }

  return {
    supported: true,
    platform,
    installed: false,
    executable: null,
    version: null,
    queryError,
    source: null,
  };
}

/** Start an executable previously located by detectUuDesktop; never accepts a UI-supplied path. */
export async function launchUuDesktop(executable, { spawnImpl = spawn, fileExists = existsSync } = {}) {
  if (!isUuExecutablePath(executable) || !fileExists(executable)) {
    throw new Error('未找到可启动的 UU 远程程序，请手动打开 UU 远程或前往官网下载');
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(executable, [], { detached: true, stdio: 'ignore', windowsHide: false });
    } catch (error) {
      reject(error);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      try {
        child.unref();
      } catch {
        /* unref is best effort */
      }
      resolve({ launched: true });
    });
  });
}
