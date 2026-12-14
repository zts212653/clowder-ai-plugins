import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROFILE_HOME_KEYS = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
];

/** Kill the helper and every native process it started, mirroring the Host's owned tree. */
export function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      // Fall back to a direct kill below.
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

/**
 * Build a Host-shaped native runtime that runs the real built helper as a child process.
 * Each launch plan maps to a helper mode; the helper reads its descriptor from
 * AGENT_ADAPTER_INPUT_FILE exactly like the Host does.
 */
export async function createHarness(t, { helper, plans, fixture, env = {}, launch = {}, readOnly = false }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codeagent-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = join(root, 'workspace');
  // Corrected Host shape: `hostHome` is the durable user profile addressed by the serve fixtures.
  // The helper starts with a private `privateProfileHome` (input.profileHome); its HOME,
  // USERPROFILE and all five profile cache variables are exactly that value. Each launch gets a
  // separate `runHome` that only holds its input descriptor and shadow home.
  const hostHome = join(root, 'profile');
  const privateProfileHome = join(root, 'helper');
  await Promise.all([
    mkdir(privateProfileHome, { recursive: true }),
    mkdir(workspace, { recursive: true }),
    mkdir(join(hostHome, '.cac'), { recursive: true }),
  ]);

  const state = {
    root,
    hostHome,
    workspace,
    capabilityCacheDir: join(root, 'capability-cache'),
    // Legacy fixture names kept for the serve tests that address the durable host config dir.
    profileHome: hostHome,
    privateProfileHome,
    helperHome: privateProfileHome,
    readOnly,
    env: { ...env },
    launch: { ...launch },
    recorded: [],
    runs: [],
    children: [],
    compaction: undefined,
  };
  let index = 0;

  const runtime = {
    async prepare({ resumeNativeSessionId } = {}) {
      const resume = typeof resumeNativeSessionId === 'string' ? resumeNativeSessionId : '';
      if (resume) state.launch.nativeSessionId = resume;
      return { readOnly: state.readOnly, ...(resume ? { nativeSessionId: resume } : {}) };
    },
    async recordPreparedInput(input) {
      state.recorded.push(input);
    },
    async publishCompaction(observed) {
      state.compaction = observed;
    },
    async openProcess({ planId }, signal) {
      const mode = plans[planId];
      assert.ok(mode, `unexpected launch plan ${planId}`);
      const runHome = join(root, `run-${index++}`);
      await mkdir(runHome);
      // The Host starts the helper with all profile variables equal to input.profileHome. Cache
      // subdirectories are restored only for a real CLI/turn child, never for a shadow probe.
      const helperProfileEnv = Object.fromEntries(PROFILE_HOME_KEYS.map((key) => [key, privateProfileHome]));
      const descriptor = {
        hostHome,
        profileHome: privateProfileHome,
        workspace,
        runHome,
        command: process.execPath,
        args: [fixture],
        instructions: 'fixture identity',
        prompt: 'fixture prompt',
        ...state.launch,
        ...(state.readOnly ? { readOnly: true } : {}),
      };
      const inputFile = join(runHome, 'input.json');
      await writeFile(inputFile, JSON.stringify(descriptor), { encoding: 'utf8', mode: 0o600 });
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const helperEnv = {
        ...process.env,
        AGENT_ADAPTER_INPUT_FILE: inputFile,
        ...helperProfileEnv,
        // Detection capability probes are fingerprint-cached on disk; keep every
        // test's cache private to its temp root so env-driven help variants
        // (legacy/bare-mode/no-auth fixtures) never leak between tests.
        CODEAGENT_CAPABILITY_CACHE_DIR: state.capabilityCacheDir,
        FAKE_CODEAGENT_CLI_EXPECT_SCRATCH_HOME: privateProfileHome,
        FAKE_CODEAGENT_EXPECT_TURN_HOME: '1',
        FAKE_CODEAGENT_EXPECT_TURN_CACHES: mode === 'turn' ? '1' : '0',
        FAKE_CODEAGENT_EXPECT_REAL_HOME: hostHome,
        ...state.env,
      };
      const child = spawn(process.execPath, [helper, mode], {
        cwd: workspace,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: helperEnv,
      });
      state.children.push(child);
      child.stdin.on('error', () => {});
      state.runs.push({
        planId,
        mode,
        descriptor,
        child,
        profileEnv: Object.fromEntries(PROFILE_HOME_KEYS.map((key) => [key, helperEnv[key]])),
      });
      const closed = new Promise((resolve) => {
        child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }));
      });
      const exited = (async () => {
        const { code, signal: exitSignal } = await closed;
        return { code, signal: exitSignal };
      })();
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        exit: (async function* () {
          yield await exited;
        })(),
        async write(data) {
          if (!child.stdin.destroyed) child.stdin.write(data);
        },
        async writeFrozenInput() {
          if (!child.stdin.destroyed) {
            child.stdin.write(JSON.stringify({ prompt: descriptor.prompt }) + '\n');
          }
        },
        async endInput() {
          if (!child.stdin.destroyed) child.stdin.end();
        },
        async terminate() {
          killTree(child);
          await closed.catch(() => {});
        },
      };
    },
  };

  t.after(() => {
    for (const child of state.children) killTree(child);
  });

  return {
    ...state,
    runtime,
    get compaction() {
      return state.compaction;
    },
  };
}

export async function readJsonLines(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
