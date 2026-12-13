import { execFile } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { modelOptions, spawnCodeAgent } from './config.mjs';

/**
 * Known CodeAgent CLI option arities & aliases (ported from ai-hub-huawei core/codeagent-capabilities.js)
 * so older releases such as 1.2605 drop unrecognized flags instead of exiting with unknown-option errors.
 */
export const ARITY = Object.freeze({
  '--disable-update': 0,
  '--skip-safe-check': 0,
  '--strict-mcp-config': 0,
  '--fork-session': 0,
  '--no-chrome': 0,
  '--disable-slash-commands': 0,
  '--continue': 0,
  '--print': 0,
  '--verbose': 0,
  '--include-partial-messages': 0,
  '--bare': 0,
  '--no-session-persistence': 0,
  '--setting-sources': 1,
  '--settings': 1,
  '--model': 1,
  '--effort': 1,
  '--permission-mode': 1,
  '--append-system-prompt-file': 1,
  '--system-prompt-file': 1,
  '--disabled-mcp-servers': 1,
  '--add-dir': 1,
  '--session-id': 1,
  '--tools': 1,
  '--output-format': 1,
  '--input-format': 1,
  '--mcp-config': 'many',
});

export const ALIASES = Object.freeze({
  '--append-system-prompt-file': ['--append-system-prompt'],
  '--system-prompt-file': ['--system-prompt'],
  '--resume': ['-r'],
  '--print': ['-p'],
});

export const OPTIONAL_VALUE = new Set(['--resume']);

const CLI_TIMEOUT_MS = 4000;
const MAX_CAPTURE_BYTES = 1024 * 1024;

export function killProcessTree(child, platform = process.platform) {
  const pid = child?.pid;
  if (!pid) return;
  try {
    if (platform === 'win32') {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // Already exited
  }
}

function runBounded(command, args, { cwd, env, timeoutMs = CLI_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ ok: false, stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnCodeAgent(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ ok: false, stdout: '', stderr: error?.message || String(error), timedOut: false });
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.slice(0, MAX_CAPTURE_BYTES - stdout.length);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.slice(0, MAX_CAPTURE_BYTES - stderr.length);
    });
    child.once('error', (error) => {
      finish({ ok: false, stdout, stderr: error?.message || String(error), timedOut: false });
    });
    child.once('close', (code) => {
      finish({ ok: code === 0, code, stdout, stderr, timedOut: false });
    });
  });
}

/** Some CLI releases expose models without listing the command in help. */
export async function readCliModels(command, baseArgs, options) {
  const result = await runBounded(command, [...baseArgs, 'models', '-v'], options);
  if (!result.ok) return [];
  try {
    return modelOptions(JSON.parse(stripVTControlCharacters(result.stdout).trim()));
  } catch {
    return [];
  }
}

export function parseVersion(text) {
  return /\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(String(text || ''))?.[0] || '';
}

export function flagListed(helpText, flag) {
  const escaped = flag.replace(/[-]/g, '\\-');
  return new RegExp(`(?:^|[\\s,])${escaped}(?:[\\s=,<\\[]|$)`, 'm').test(String(helpText || ''));
}

export function helpSupportsServe(helpText) {
  // A wrapped description can start with "serve" in the description column, even under Commands.
  let section = 'compact';
  let column = Infinity;
  for (const line of stripVTControlCharacters(String(helpText ?? '')).split(/\r?\n/)) {
    const row = line.trim();
    if (!row || /^(?:usage|用法)\s*[:：]/i.test(row)) continue;
    const commands = /^(?:(?:available\s+)?(?:sub)?commands?|(?:可用)?子?命令(?:列表)?)\s*[:：]?$/i.test(row);
    if (commands || /^(?:options|flags|examples|选项|示例)$|[:：]$/i.test(row)) {
      section = commands ? 'commands' : 'other';
      column = Infinity;
      continue;
    }
    if (section === 'other') continue;
    const indent = line.search(/\S/);
    column = Math.min(column, indent);
    if (indent !== column || !/^serve(?:\s|$)/.test(row)) continue;
    // Without a heading, require a bare name, an argument marker or a table separator.
    if (section === 'commands' || /^serve(?:$|\t|\s{2,}|\s+(?:\[|<|-))/.test(row)) return true;
  }
  return false;
}

/** Probe `--version` and `--help` in parallel with bounded timeout. */
export async function probeCliCapabilities(command, baseArgs = [], { cwd, env, timeoutMs = CLI_TIMEOUT_MS, checkModels = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  const [verRes, helpRes] = await Promise.all([
    runBounded(command, [...baseArgs, '--version'], { cwd, env, timeoutMs }),
    runBounded(command, [...baseArgs, '--help'], { cwd, env, timeoutMs }),
  ]);
  const helpText = stripVTControlCharacters([helpRes.stdout, helpRes.stderr].filter(Boolean).join('\n'));
  if (/^\s*Usage:\s+node(?:\.exe)?\s+\[options\]/im.test(helpText)) {
    return { reachable: false, version: '', help: '', supportsServe: false, reason: 'codeagent_cli_entry_missing' };
  }
  const usableHelp = /(?:^|\s)--[a-z]/m.test(helpText) ? helpText : '';
  const version = parseVersion(verRes.stdout || verRes.stderr || helpText);
  let reachable = Boolean(verRes.ok || helpRes.ok || version || usableHelp);
  // Some Windows launchers reject metadata flags but expose a usable model catalog.
  // Stay inside the original probe budget and never infer serve support from the model list.
  const remaining = deadline - Date.now();
  if (!reachable && checkModels && remaining > 0) {
    reachable = (await readCliModels(command, baseArgs, { cwd, env, timeoutMs: remaining })).length > 0;
  }
  return {
    reachable,
    ...(!reachable && (verRes.timedOut || helpRes.timedOut) ? { reason: 'native_probe_timeout' } : {}),
    version,
    help: usableHelp,
    supportsServe: helpSupportsServe(helpRes.ok ? helpText : usableHelp),
  };
}

/** Drop CLI flags absent from `--help`, keeping their arguments aligned. If help is empty, return args unchanged. */
export function filterCliArgs(args, helpText) {
  if (!helpText) return { args: args.slice(), dropped: [] };
  const out = [];
  const dropped = [];
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i]);
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const known = Object.prototype.hasOwnProperty.call(ARITY, flag) || OPTIONAL_VALUE.has(flag);
    const candidates = [flag, ...(ALIASES[flag] || [])];
    if (!known || candidates.some((candidate) => flagListed(helpText, candidate))) {
      out.push(args[i]);
      continue;
    }
    dropped.push(flag);
    if (eqIdx > 0) continue;
    if (OPTIONAL_VALUE.has(flag)) {
      if (i + 1 < args.length && !String(args[i + 1]).startsWith('-')) i++;
      continue;
    }
    const arity = ARITY[flag];
    if (arity === 'many') {
      while (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) i++;
    } else {
      i += arity;
    }
  }
  return { args: out, dropped };
}
