import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PROCESS_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const windowsProcessQuery = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  `$rows = @(Get-CimInstance Win32_Process -Filter "Name = 'opencode.exe'" -ErrorAction Stop | Select-Object CommandLine)`,
  'ConvertTo-Json -InputObject $rows -Compress',
].join('; ');

function hasSessionArgument(args, sessionId) {
  return args.some(
    (arg, index) =>
      ((arg === '--session' || arg === '-s') && args[index + 1] === sessionId) || arg === `--session=${sessionId}`,
  );
}

// Windows only treats backslashes specially when followed by a double quote.
function splitWindowsCommandLine(commandLine) {
  const args = [];
  const separator = /[ \t]/;
  let index = 0;
  while (index < commandLine.length) {
    if (separator.test(commandLine[index])) {
      index++;
      continue;
    }
    let arg = '';
    let quoted = false;
    while (index < commandLine.length && (quoted || !separator.test(commandLine[index]))) {
      const start = index;
      while (commandLine[index] === '\\') index++;
      if (commandLine[index] !== '"') {
        if (index > start) arg += commandLine.slice(start, index);
        else arg += commandLine[index++];
        continue;
      }
      const backslashes = index - start;
      arg += '\\'.repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 !== 0) arg += '"';
      else if (quoted && commandLine[index + 1] === '"') {
        arg += '"';
        index++;
      } else quoted = !quoted;
      index++;
    }
    args.push(arg);
  }
  return args;
}

export function hasOpenCodeSessionProcess(output, sessionId) {
  return output.split('\n').some((line) => {
    const words = line.trim().split(/\s+/);
    if (!words.some((word) => /(?:^|\/)opencode$/.test(word))) return false;
    const end = words.indexOf('--');
    return hasSessionArgument(end < 0 ? words : words.slice(0, end), sessionId);
  });
}

export async function assertOpenCodeSessionProcessInactive(sessionId) {
  const windows = process.platform === 'win32';
  const { stdout } = windows
    ? await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsProcessQuery], {
        timeout: 5_000,
        maxBuffer: PROCESS_SNAPSHOT_MAX_BYTES,
        windowsHide: true,
      })
    : await execFileAsync('ps', ['-axo', 'command='], { timeout: 1500, maxBuffer: PROCESS_SNAPSHOT_MAX_BYTES });
  const active = windows
    ? parseWindowsProcesses(stdout).some(({ CommandLine }) => {
        const args = splitWindowsCommandLine(CommandLine);
        const end = args.indexOf('--', 1);
        return hasSessionArgument(args.slice(1, end < 0 ? undefined : end), sessionId);
      })
    : hasOpenCodeSessionProcess(stdout, sessionId);
  if (active) throw Object.assign(new Error('This session is running in OpenCode'), { code: 'SESSION_ACTIVE_WRITER' });
}

function parseWindowsProcesses(stdout) {
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.CommandLine !== 'string' || !row.CommandLine.trim()))
    throw new Error('OpenCode writer check is unavailable');
  return rows;
}
