import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { readClaudeSdkCatalog } from './catalog-probe.mjs';

const args = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
  '--tools', '', '--setting-sources=', '--strict-mcp-config', '--permission-mode', 'plan', '--no-session-persistence'];

export function parseClaudeStableVersion(banner, minimum = 334) {
  const version = /^\s*((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))[ \t]+\(Claude Code\)\s*$/.exec(banner)?.[1];
  if (!version) return;
  const [major, minor, patch] = version.split('.').map(Number);
  if ([major, minor, patch].every(Number.isSafeInteger) &&
      (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= minimum)))))
    return version;
}

async function readDisplaySettings(path) {
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isFile() || stat.size > 256 * 1024 || relative(path, await realpath(path))) return;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export async function runClaudeCatalog(launch, query) {
  const configured = launch.nativeEnvironment?.CLAUDE_CONFIG_DIR ?? join(launch.hostHome, '.claude');
  const settings = await Promise.all([
    join(launch.workspace, '.claude/settings.local.json'),
    join(launch.workspace, '.claude/settings.json'),
    join(configured, 'settings.json'),
  ].map(readDisplaySettings));
  const { ANTHROPIC_MODEL: model, CLAUDE_CODE_EFFORT_LEVEL: effort } = launch.environmentDefaults ?? {};
  const signal = AbortSignal.timeout(23_000);
  return readClaudeSdkCatalog(query, {
    requestId: 'catalog', cwd: launch.runHome, requestedModel: launch.model, settings,
    environmentDefaults: { model, effort },
  }, { signal, nativeRuntime: {
    async openProcess(_request, requested) {
      requested.throwIfAborted();
      const env = { ...process.env, CLAUDE_CONFIG_DIR: launch.runHome,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
        DISABLE_ERROR_REPORTING: '1', DISABLE_TELEMETRY: '1' };
      delete env.AGENT_ADAPTER_INPUT_FILE;
      const child = spawn(launch.command, [...launch.args, ...args], {
        cwd: launch.runHome, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      const exited = once(child, 'close');
      void exited.catch(() => {});
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        exit: (async function* () { const [code, signal] = await exited; yield { code, signal }; })(),
        write: (chunk) => new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve())),
        async endInput() { child.stdin.end(); },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await exited;
        },
      };
    },
  } });
}
