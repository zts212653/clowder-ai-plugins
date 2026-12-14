import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capabilityCacheFile, fingerprintBinary } from '../src/capability-cache.mjs';
import plugin from '../src/index.mjs';
import { createHarness, pidAlive, waitFor } from './fixtures/harness.mjs';

const nativeHelper = fileURLToPath(new URL('../dist/native-helper.mjs', import.meta.url));
const cliHelper = fileURLToPath(new URL('../dist/cli-helper.mjs', import.meta.url));
const helperFor = (mode) => (mode === 'serve' ? nativeHelper : cliHelper);

const DETECT_PREFIX = '[agent-codeagent] detect ';

async function createRig(t) {
  const root = await mkdtemp(join(tmpdir(), 'codeagent-fast-detect-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const rig = {
    root,
    hostHome: join(root, 'profile'),
    helperHome: join(root, 'helper'),
    workspace: join(root, 'workspace'),
    cacheDir: join(root, 'capability-cache'),
    seq: 0,
  };
  await Promise.all([
    mkdir(join(rig.hostHome, '.cac'), { recursive: true }),
    mkdir(rig.helperHome, { recursive: true }),
    mkdir(rig.workspace, { recursive: true }),
  ]);
  return rig;
}

/** A usable local login: the CLI is present and the profile holds login material. */
async function seedLogin(rig) {
  await writeFile(
    join(rig.hostHome, '.cac', '.credentials.json'),
    JSON.stringify({ idaasOAuth: { xAuthToken: 'fixture-credential-material' } }),
    { encoding: 'utf8', mode: 0o600 },
  );
}

async function writeTree(entries) {
  for (const [path, contents] of entries) {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, contents);
  }
}

function diagnosticsOf(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => {
      const at = line.indexOf(DETECT_PREFIX);
      if (at < 0) return null;
      try {
        return JSON.parse(line.slice(at + DETECT_PREFIX.length));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** Run one real helper detect exactly like the Host does, capturing frames and timing. */
async function invokeDetect(rig, { mode, launch = {}, env = {} }) {
  const runHome = join(rig.root, `run-${rig.seq++}`);
  await mkdir(runHome, { recursive: true });
  const descriptor = {
    hostHome: rig.hostHome,
    profileHome: rig.helperHome,
    workspace: rig.workspace,
    runHome,
    command: process.execPath,
    args: [],
    ...launch,
  };
  const inputFile = join(runHome, 'input.json');
  await writeFile(inputFile, JSON.stringify(descriptor), { encoding: 'utf8', mode: 0o600 });
  const startedAt = performance.now();
  const child = spawn(process.execPath, [helperFor(mode), 'detect'], {
    cwd: rig.workspace,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGENT_ADAPTER_INPUT_FILE: inputFile,
      HOME: rig.helperHome,
      USERPROFILE: rig.helperHome,
      APPDATA: rig.helperHome,
      LOCALAPPDATA: rig.helperHome,
      XDG_CONFIG_HOME: rig.helperHome,
      XDG_DATA_HOME: rig.helperHome,
      XDG_CACHE_HOME: rig.helperHome,
      CODEAGENT_CAPABILITY_CACHE_DIR: rig.cacheDir,
      CODEAGENT_DISABLE_REGISTRY_PATH: '1',
      ...env,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.once('close', resolve));
  const elapsedMs = performance.now() - startedAt;
  const frames = stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  return { code, frames, stderr, diagnostic: diagnosticsOf(stderr), elapsedMs };
}

/** Run one real helper turn and capture when the `prepared` frame was emitted. */
async function invokeTurn(rig, { launch = {}, env = {}, prompt = 'fixture prompt' }) {
  const runHome = join(rig.root, `turn-${rig.seq++}`);
  await mkdir(runHome, { recursive: true });
  const descriptor = {
    hostHome: rig.hostHome,
    profileHome: rig.helperHome,
    workspace: rig.workspace,
    runHome,
    command: process.execPath,
    args: [],
    prompt,
    instructions: '',
    ...launch,
  };
  const inputFile = join(runHome, 'input.json');
  await writeFile(inputFile, JSON.stringify(descriptor), { encoding: 'utf8', mode: 0o600 });
  const startedAt = performance.now();
  const child = spawn(process.execPath, [cliHelper, 'turn'], {
    cwd: rig.workspace,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGENT_ADAPTER_INPUT_FILE: inputFile,
      HOME: rig.helperHome,
      USERPROFILE: rig.helperHome,
      CODEAGENT_CAPABILITY_CACHE_DIR: rig.cacheDir,
      CODEAGENT_DISABLE_REGISTRY_PATH: '1',
      ...env,
    },
  });
  const frames = [];
  let preparedAt = 0;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    try {
      const frame = JSON.parse(text);
      if (frame.event === 'prepared') preparedAt = performance.now() - startedAt;
      frames.push(frame);
    } catch {
      // Anything that is not a frame is ignored here.
    }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {});
  // The helper reads the frozen prompt only after `prepared`; the pipe buffers it.
  child.stdin.end(`${JSON.stringify({ prompt })}\n`);
  const code = await new Promise((resolve) => child.once('close', resolve));
  return { code, frames, preparedAt, stderr, elapsedMs: performance.now() - startedAt };
}

/** A slow enterprise stub: every `--help` burns `delayMs` (6s beats the old 4s limit). */
function slowStubLines(delayMs = 6000) {
  return [
    "import { appendFileSync } from 'node:fs';",
    "if (process.argv.includes('--help')) {",
    "  appendFileSync(process.env.SLOW_PROBE_LOG, 'help\\n');",
    `  await new Promise((resolve) => setTimeout(resolve, ${delayMs}));`,
    "  process.stdout.write('Usage: codeagent [options]\\n\\nOptions:\\n  --print  Print response and exit\\n\\nCommands:\\n  serve  Start the server\\n');",
    '}',
    'process.exit(0);',
  ];
}

async function writeSlowStub(rig, { log, delayMs = 6000 } = {}) {
  const dir = join(rig.root, 'slow-cli');
  await mkdir(dir, { recursive: true });
  const stub = join(dir, 'cli.mjs');
  const content = slowStubLines(delayMs).join('\n');
  await writeTree([
    [join(dir, 'package.json'), JSON.stringify({ name: 'fixture-codeagent-cli', version: '1.2615.02.05' })],
    [stub, content],
  ]);
  return { stub, content, log: log ?? join(rig.root, 'slow-probe.log') };
}

async function countLines(file) {
  try {
    const text = await readFile(file, 'utf8');
    return text.split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

test('cli detect answers ready in milliseconds on a 6s slow-machine stub with zero spawns', { timeout: 60_000 }, async (t) => {
  const rig = await createRig(t);
  await seedLogin(rig);
  const { stub, log } = await writeSlowStub(rig);
  const launch = { args: [stub] };
  const env = { SLOW_PROBE_LOG: log };
  const expected = [
    {
      status: 'ready',
      version: '1.2615.02.05',
      supportsNativeTool: true,
      capabilities: { carriers: ['cli'] },
    },
  ];

  // The very first node boot after a build can cost more than the detection
  // budget; the Host-visible steady state is what the fix is about.
  const cold = await invokeDetect(rig, { mode: 'cli', launch, env });
  assert.equal(cold.code, 0);
  assert.deepEqual(cold.frames, expected);
  assert.ok(cold.elapsedMs < 500, `cold cli detect took ${cold.elapsedMs.toFixed(0)}ms`);

  // Steady state: the latency is measured as the best of three runs, because
  // the test runner shares this machine with every other test file. The
  // workload itself (probeMs) is asserted on every single run: a single spawn
  // of this stub costs 6s, so anything in the millisecond range proves that
  // detection never started a child process.
  const runs = [];
  for (let index = 0; index < 3; index++) runs.push(await invokeDetect(rig, { mode: 'cli', launch, env }));
  for (const run of runs) {
    assert.equal(run.code, 0);
    assert.deepEqual(run.frames, expected);
    assert.ok(run.diagnostic[0].probeMs < 50, `detection work took ${run.diagnostic[0].probeMs}ms`);
  }
  const best = Math.min(...runs.map((run) => run.elapsedMs));
  // The legacy 4s `--version` + `--help` probe would have judged this machine
  // unavailable after 4s; file-only detection never starts the client at all.
  assert.ok(best < 200, `cli detect took ${best.toFixed(0)}ms`);
  assert.equal(existsSync(log), false);
});

test('serve detect probes --help once with the wide budget, then answers from the fingerprint cache', { timeout: 60_000 }, async (t) => {
  const rig = await createRig(t);
  await seedLogin(rig);
  const { stub, log } = await writeSlowStub(rig);

  const first = await invokeDetect(rig, {
    mode: 'serve',
    launch: { args: [stub] },
    env: { SLOW_PROBE_LOG: log },
  });
  assert.equal(first.code, 0);
  assert.deepEqual(first.frames, [
    { status: 'ready', version: '1.2615.02.05', supportsNativeTool: true },
  ]);
  // One wide-budget probe: beyond the old 4s limit but inside the 30s budget.
  assert.ok(first.elapsedMs >= 5_800, `cold serve detect took ${first.elapsedMs.toFixed(0)}ms`);
  assert.ok(first.elapsedMs < 30_000, `cold serve detect took ${first.elapsedMs.toFixed(0)}ms`);
  assert.equal(await countLines(log), 1);
  assert.equal(first.diagnostic.length, 1);
  assert.equal(first.diagnostic[0].cacheHit, false);
  assert.equal(first.diagnostic[0].timedOut, false);
  assert.equal(first.diagnostic[0].directExe, false);
  assert.equal(first.diagnostic[0].versionSource, 'package_json');

  const record = JSON.parse(
    await readFile(capabilityCacheFile(fingerprintBinary(process.execPath, [stub]), { dir: rig.cacheDir }), 'utf8'),
  );
  assert.equal(record.helpOk, true);
  assert.equal(record.supportsServe, true);
  assert.equal(record.timedOut, false);

  const warmRuns = [];
  for (let index = 0; index < 2; index++) {
    warmRuns.push(await invokeDetect(rig, { mode: 'serve', launch: { args: [stub] }, env: { SLOW_PROBE_LOG: log } }));
  }
  for (const second of warmRuns) {
    assert.deepEqual(second.frames, first.frames);
    assert.equal(second.diagnostic[0].cacheHit, true);
  }
  const bestWarm = Math.min(...warmRuns.map((run) => run.elapsedMs));
  assert.ok(bestWarm < 200, `warm serve detect took ${bestWarm.toFixed(0)}ms`);
  assert.equal(await countLines(log), 1);
});

test('a changed or touched binary invalidates the fingerprint cache and is re-probed', { timeout: 60_000 }, async (t) => {
  const rig = await createRig(t);
  await seedLogin(rig);
  const { stub, content, log } = await writeSlowStub(rig, { delayMs: 0 });
  const detect = () => invokeDetect(rig, { mode: 'serve', launch: { args: [stub] }, env: { SLOW_PROBE_LOG: log } });

  const first = await detect();
  assert.equal(first.frames[0].status, 'ready');
  assert.equal(await countLines(log), 1);
  await detect();
  assert.equal(await countLines(log), 1, 'a warm fingerprint must not spawn');

  // An upgrade rewrites the binary: size and mtime change, the record is stale.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(stub, `${content}\n// upgraded build\n`);
  const upgraded = await detect();
  assert.equal(upgraded.frames[0].status, 'ready');
  assert.equal(upgraded.diagnostic[0].cacheHit, false);
  assert.equal(await countLines(log), 2);

  // A same-content rewrite still moves mtime and must be re-probed too.
  await utimes(stub, new Date(), new Date(Date.now() + 10_000));
  const touched = await detect();
  assert.equal(touched.frames[0].status, 'ready');
  assert.equal(touched.diagnostic[0].cacheHit, false);
  assert.equal(await countLines(log), 3);
});

test('a persistently slow serve probe degrades inside the Host detect budget and kills its process tree', { timeout: 90_000 }, async (t) => {
  const rig = await createRig(t);
  await seedLogin(rig);
  const dir = join(rig.root, 'hanging-cli');
  const stub = join(dir, 'cli.mjs');
  const pidFile = join(rig.root, 'grandchild.pid');
  const probeLog = join(rig.root, 'hang-probe.log');
  await writeTree([
    [join(dir, 'package.json'), JSON.stringify({ name: 'fixture-codeagent-cli', version: '1.2615.02.05' })],
    [
      stub,
      [
        "import { spawn } from 'node:child_process';",
        "import { appendFileSync, writeFileSync } from 'node:fs';",
        "if (process.argv.includes('--help')) {",
        "  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });",
        '  writeFileSync(process.env.HANG_PID_FILE, String(grandchild.pid));',
        "  appendFileSync(process.env.HANG_PROBE_LOG, 'help\\n');",
        '  setInterval(() => {}, 1000);',
        '  await new Promise(() => {});',
        '}',
        'process.exit(0);',
      ].join('\n'),
    ],
  ]);

  const serve = await invokeDetect(rig, {
    mode: 'serve',
    launch: { args: [stub] },
    env: { HANG_PID_FILE: pidFile, HANG_PROBE_LOG: probeLog },
  });
  assert.equal(serve.code, 0);
  assert.deepEqual(serve.frames, [{ status: 'unavailable', reason: 'serve_probe_timeout' }]);
  assert.equal(serve.diagnostic[0].timedOut, true);
  assert.equal(serve.diagnostic[0].reason, 'serve_probe_timeout');
  // The per-callsite budget is 7s, strictly inside the Host's 10s detect
  // deadline: the action settles with a typed reason instead of being killed.
  assert.ok(serve.elapsedMs >= 6_500, `timeout detect took ${serve.elapsedMs.toFixed(0)}ms`);
  assert.ok(serve.elapsedMs < 10_000, `timeout detect took ${serve.elapsedMs.toFixed(0)}ms`);

  const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  assert.equal(
    await waitFor(() => !pidAlive(grandchildPid), { timeoutMs: 10_000, intervalMs: 100 }),
    true,
    'the timed-out probe tree must be killed, not orphaned',
  );

  // The CLI carrier is unaffected: it never runs the probe.
  const cli = await invokeDetect(rig, {
    mode: 'cli',
    launch: { args: [stub] },
    env: { HANG_PID_FILE: pidFile, HANG_PROBE_LOG: probeLog },
  });
  assert.deepEqual(cli.frames, [
    {
      status: 'ready',
      version: '1.2615.02.05',
      supportsNativeTool: true,
      capabilities: { carriers: ['cli'] },
    },
  ]);
  // If detection had probed this hanging stub it would have blocked on the
  // 1500ms timeout; a file-only detect returns long before that.
  assert.ok(cli.elapsedMs < 1000, `cli detect took ${cli.elapsedMs.toFixed(0)}ms`);
});

test('a persistently slow machine is short-cached for 60s and recovers on the next TTL retry', { timeout: 120_000 }, async (t) => {
  const rig = await createRig(t);
  await seedLogin(rig);
  const dir = join(rig.root, 'cold-then-warm-cli');
  const stub = join(dir, 'cli.mjs');
  const probeLog = join(rig.root, 'cold-warm-probe.log');
  await writeTree([
    [join(dir, 'package.json'), JSON.stringify({ name: 'fixture-codeagent-cli', version: '1.2615.02.05' })],
    [
      stub,
      [
        "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
        "if (process.argv.includes('--help')) {",
        "  appendFileSync(process.env.SLOW_PROBE_LOG, 'help\\n');",
        '  if (!existsSync(process.env.COLD_MARKER)) {',
        "    writeFileSync(process.env.COLD_MARKER, 'cold');",
        '    setInterval(() => {}, 1000);',
        '    await new Promise(() => {});',
        '  }',
        "  process.stdout.write('Usage: codeagent [options]\\n\\nOptions:\\n  --print  Print response and exit\\n\\nCommands:\\n  serve  Start the server\\n');",
        '}',
        'process.exit(0);',
      ].join('\n'),
    ],
  ]);
  const launch = { args: [stub] };
  const env = { SLOW_PROBE_LOG: probeLog, COLD_MARKER: join(rig.root, 'cold-marker') };
  const cacheFile = capabilityCacheFile(fingerprintBinary(process.execPath, [stub]), { dir: rig.cacheDir });

  const cold = await invokeDetect(rig, { mode: 'serve', launch, env });
  assert.equal(cold.code, 0);
  assert.deepEqual(cold.frames, [{ status: 'unavailable', reason: 'serve_probe_timeout' }]);
  assert.equal(cold.diagnostic[0].timedOut, true);
  assert.equal(await countLines(probeLog), 1);
  assert.equal(existsSync(cacheFile), true);
  assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).timedOut, true);

  // A second detect inside the 60s TTL answers from the negative record instead
  // of making the user wait another 7s.
  const cached = await invokeDetect(rig, { mode: 'serve', launch, env });
  assert.equal(cached.code, 0);
  assert.deepEqual(cached.frames, [{ status: 'unavailable', reason: 'serve_probe_timeout' }]);
  assert.equal(cached.diagnostic[0].cacheHit, true);
  assert.ok(cached.elapsedMs < 3_000, `cached detect took ${cached.elapsedMs.toFixed(0)}ms`);
  assert.equal(await countLines(probeLog), 1);

  // Once the TTL expires (or the machine restarts warm) the probe runs again
  // and the recovered 1.2s machine is detected as ready.
  const record = JSON.parse(await readFile(cacheFile, 'utf8'));
  record.probedAt -= 61_000;
  await writeFile(cacheFile, JSON.stringify(record));
  const recovered = await invokeDetect(rig, { mode: 'serve', launch, env });
  assert.equal(recovered.code, 0);
  assert.deepEqual(recovered.frames, [{ status: 'ready', version: '1.2615.02.05', supportsNativeTool: true }]);
  assert.equal(recovered.diagnostic[0].cacheHit, false);
  assert.equal(await countLines(probeLog), 2);
  assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).timedOut, false);
});

test('a cold turn probe times out at 4.5s, passes the args through and still starts the conversation', { timeout: 90_000 }, async (t) => {
  const rig = await createRig(t);
  const dir = join(rig.root, 'slow-turn-cli');
  const stub = join(dir, 'cli.mjs');
  const argsLog = join(rig.root, 'turn-args.log');
  const help =
    'Usage: codeagent [options]\n\nOptions:\n  --print  Print response and exit\n\nCommands:\n  serve  Start the server\n';
  await writeTree([
    [join(dir, 'package.json'), JSON.stringify({ name: 'fixture-codeagent-cli', version: '1.2615.02.05' })],
    [
      stub,
      [
        "import { appendFileSync } from 'node:fs';",
        "if (process.argv.includes('--help')) {",
        '  await new Promise((resolve) => setTimeout(resolve, 6000));',
        `  process.stdout.write(${JSON.stringify(help)});`,
        '  process.exit(0);',
        '}',
        "appendFileSync(process.env.TURN_ARGS_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');",
        'await new Promise((resolve) => {',
        "  let text = '';",
        "  process.stdin.setEncoding('utf8');",
        '  process.stdin.on(\'data\', (chunk) => { text += chunk; });',
        "  process.stdin.on('end', () => resolve(text));",
        '});',
        "const at = process.argv.indexOf('--session-id');",
        "const sessionId = (at >= 0 && process.argv[at + 1]) || 'fixture-session';",
        `process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' }) + '\\n');`,
        `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'fixture answer', session_id: sessionId, num_turns: 1 }) + '\\n');`,
      ].join('\n'),
    ],
  ]);

  const run = await invokeTurn(rig, { launch: { args: [stub] }, env: { TURN_ARGS_LOG: argsLog } });
  assert.equal(run.code, 0, run.stderr);
  // The Host bounds startTurn through the first `prepared` frame at 10s; the
  // 4.5s probe budget (plus its bounded tree kill) keeps the helper inside it.
  assert.ok(run.preparedAt > 0, 'the helper never emitted prepared');
  assert.ok(run.preparedAt > 4_000, `prepared after only ${run.preparedAt.toFixed(0)}ms`);
  assert.ok(run.preparedAt < 9_500, `prepared after ${run.preparedAt.toFixed(0)}ms`);
  assert.deepEqual(
    run.frames.filter((frame) => frame.event === 'exit').map((frame) => frame.code),
    [0],
  );
  assert.ok(run.elapsedMs < 10_000, `turn finished in ${run.elapsedMs.toFixed(0)}ms`);

  // The timed-out help probe degrades to pass-through: flags the missing help
  // cannot confirm are still handed to the real CLI, and --bare is not invented.
  const [args] = (await readFile(argsLog, 'utf8')).split(/\r?\n/).filter(Boolean);
  const passed = JSON.parse(args);
  assert.ok(passed.includes('--print'));
  assert.ok(passed.includes('--include-partial-messages'));
  assert.ok(passed.includes('--skip-safe-check'));
  assert.equal(passed.includes('--bare'), false);
});

test('a real CodeAgentCLI layout resolves to the direct exe and reads its version without spawning', { timeout: 60_000 }, async (t) => {
  const rig = await createRig(t);
  await seedLogin(rig);
  const installDir = join(rig.root, 'ProgramFiles', 'CodeAgentCLI');
  const version = '1.2615.02.05';
  const exe = join(installDir, 'versions', version, 'bin', 'codeagentcli.exe');
  await writeTree([
    [join(installDir, 'codeagent'), 'installer helper without an extension'],
    [join(installDir, 'codeagent.bat'), '@echo off\r\n'],
    [join(installDir, 'current.json'), JSON.stringify({ version })],
    // A non-PE fixture: any spawn attempt would fail, proving detection is file-only.
    [exe, 'MZ fixture binary'],
    [join(installDir, 'versions', version, 'bin', 'app', 'manifest.json'), '{}'],
  ]);

  const invoke = () =>
    invokeDetect(rig, { mode: 'cli', launch: { command: join(installDir, 'codeagent.bat'), args: [] } });
  const first = await invoke();
  const second = await invoke();
  for (const run of [first, second]) {
    assert.equal(run.code, 0);
    assert.deepEqual(run.frames, [
      {
        status: 'ready',
        version,
        supportsNativeTool: true,
        capabilities: { carriers: ['cli'] },
      },
    ]);
    assert.equal(run.diagnostic[0].resolvedPath, exe);
    assert.equal(run.diagnostic[0].directExe, true);
    assert.equal(run.diagnostic[0].versionSource, 'current_json');
    assert.equal(run.diagnostic[0].timedOut, false);
    assert.ok(run.diagnostic[0].probeMs < 100, `detection work took ${run.diagnostic[0].probeMs}ms`);
    assert.doesNotMatch(JSON.stringify(run.diagnostic), /credential|token|secret/i);
  }
  assert.ok(
    Math.min(first.elapsedMs, second.elapsedMs) < 200,
    `cli detect took ${Math.min(first.elapsedMs, second.elapsedMs).toFixed(0)}ms`,
  );
});

test('the Host-visible adapter reports the direct-exe install from one helper frame', { timeout: 60_000 }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'codeagent-fast-detect-adapter-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const installDir = join(base, 'CodeAgentCLI');
  const version = '1.2615.02.05';
  await writeTree([
    [join(installDir, 'codeagent.bat'), '@echo off\r\n'],
    [join(installDir, 'current.json'), JSON.stringify({ version })],
    [join(installDir, 'versions', version, 'bin', 'codeagentcli.exe'), 'MZ fixture binary'],
    [join(installDir, 'versions', version, 'bin', 'app', 'manifest.json'), '{}'],
  ]);
  const activation = plugin.create().start();
  t.after(() => activation.stop());
  const h = await createHarness(t, {
    helper: cliHelper,
    plans: { 'cli-detect': 'detect' },
    fixture: join(installDir, 'versions', version, 'bin', 'codeagentcli.exe'),
    launch: { command: join(installDir, 'codeagent.bat'), args: [] },
  });
  await writeFile(
    join(h.hostHome, '.cac', '.credentials.json'),
    JSON.stringify({ idaasOAuth: { xAuthToken: 'fixture-credential-material' } }),
    { encoding: 'utf8', mode: 0o600 },
  );
  const context = { nativeRuntime: h.runtime, signal: AbortSignal.timeout(30_000) };
  assert.deepEqual(await activation.actions['codeagent-cli.detect']({}, context), {
    status: 'ready',
    version,
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
  });
});
