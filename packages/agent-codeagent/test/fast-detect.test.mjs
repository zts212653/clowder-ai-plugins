import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import {
  capabilityCacheDir,
  capabilityCacheFile,
  fingerprintBinary,
  readCapabilityCache,
  readCapabilityCacheRecord,
  writeCapabilityCache,
} from '../src/capability-cache.mjs';
import { resolveHelpCapabilities } from '../src/capabilities.mjs';
import {
  isUsableCliBinary,
  parseWindowsRegistryPathQuery,
  readInstalledVersion,
  readWindowsRegistryPath,
  resolveCodeAgentCommand,
  resolveCommandFile,
} from '../src/config.mjs';

const windows = process.platform === 'win32';
const root = await mkdtemp(join(tmpdir(), 'codeagent-fast-detect-unit-'));
after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

let seq = 0;
const nextDir = (name) => join(root, `${name}-${seq++}`);

async function file(path, contents = '') {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, contents);
}

const fakeEnv = (dirs = []) => ({ PATH: dirs.join(delimiter), Path: dirs.join(delimiter) });

function installLayout(installDir, version = '1.2615.02.05') {
  return Promise.all([
    file(join(installDir, 'codeagent.bat'), '@echo off\r\n'),
    file(join(installDir, 'codeagent'), 'installer helper'),
    file(join(installDir, 'current.json'), JSON.stringify({ version })),
    file(join(installDir, 'versions', version, 'bin', 'codeagentcli.exe'), 'MZ fixture binary'),
    file(join(installDir, 'versions', version, 'bin', 'app', 'manifest.json'), '{}'),
  ]);
}

test('a Windows install resolves to the direct codeagentcli.exe and skips extensionless bare files', { skip: !windows }, async () => {
  const installDir = nextDir('install');
  await installLayout(installDir);
  const exe = join(installDir, 'versions', '1.2615.02.05', 'bin', 'codeagentcli.exe');
  const env = fakeEnv();

  // A bare, extensionless file is an installer artifact, never a runnable CLI.
  assert.equal(resolveCommandFile(join(installDir, 'codeagent'), env), '');
  // A `.bat` shim is redirected to the real executable, removing the whole
  // `cmd.exe /d /s /c call` cold-start layer.
  assert.equal(resolveCommandFile(join(installDir, 'codeagent.bat'), env), exe);
  assert.deepEqual(resolveCodeAgentCommand({ command: join(installDir, 'codeagent.bat') }, env), {
    command: join(installDir, 'codeagent.bat'),
    args: [],
  });
  // The version comes from install metadata with no process start.
  assert.deepEqual(readInstalledVersion(exe), { version: '1.2615.02.05', source: 'current_json' });
  assert.equal(isUsableCliBinary(exe), true);
  assert.equal(isUsableCliBinary(join(installDir, 'codeagent')), true);

  const empty = nextDir('empty-binary');
  await file(join(empty, 'codeagentcli.exe'), '');
  assert.equal(isUsableCliBinary(join(empty, 'codeagentcli.exe')), false);
});

test('a Windows PATH lookup keeps PATH order and prefers .exe > .cmd > .bat inside one directory', { skip: !windows }, async () => {
  const same = nextDir('same-dir');
  await file(join(same, 'codeagent.bat'));
  await file(join(same, 'codeagent.cmd'), '');
  await file(join(same, 'codeagent.exe'), 'MZ');
  assert.equal(resolveCommandFile('codeagent', fakeEnv([same])), join(same, 'codeagent.exe'));
  await rm(join(same, 'codeagent.exe'));
  assert.equal(resolveCommandFile('codeagent', fakeEnv([same])), join(same, 'codeagent.cmd'));
  await rm(join(same, 'codeagent.cmd'));
  assert.equal(resolveCommandFile('codeagent', fakeEnv([same])), join(same, 'codeagent.bat'));

  // where.exe semantics: a later .exe must not hijack an earlier PATH entry.
  const earlier = nextDir('earlier');
  const later = nextDir('later');
  await file(join(earlier, 'codeagent.bat'));
  await file(join(later, 'codeagent.exe'), 'MZ');
  assert.equal(resolveCommandFile('codeagent', fakeEnv([earlier, later])), join(earlier, 'codeagent.bat'));
});

test('a newer CodeAgentCLI .bat earlier in PATH beats an older codeagent.exe later', { skip: !windows }, async () => {
  const dirA = join(root, 'new-install');
  const direct = join(dirA, 'bin', 'codeagentcli.exe');
  await file(join(dirA, 'codeagent.bat'), '@echo off\r\n');
  await file(direct, 'MZ new build');
  await file(join(dirA, 'bin', 'app', 'manifest.json'), '{}');
  // Old layout next to the new one: codeagent\bin\codeagent.exe, later in PATH.
  const dirB = join(root, 'old-install');
  await file(join(dirB, 'codeagent.exe'), 'MZ old build');
  await file(join(dirB, 'bin', 'codeagent.exe'), 'MZ old build');
  const env = fakeEnv([dirA, dirB]);
  assert.equal(resolveCommandFile('codeagent', env), direct);
  assert.deepEqual(resolveCodeAgentCommand({}, env), { command: direct, args: [] });
});

test('version metadata is read from current.json, versions/<ver>, manifest or a neighboring package.json', async () => {
  const manifestOnly = nextDir('manifest');
  const versionDir = join(manifestOnly, 'versions', '1.2616.0', 'bin');
  await file(join(versionDir, 'codeagentcli.exe'), 'MZ');
  await file(join(versionDir, 'app', 'manifest.json'), JSON.stringify({ version: '1.2616.0' }));
  // No current.json: the versions/<ver> segment is the source.
  assert.deepEqual(readInstalledVersion(join(versionDir, 'codeagentcli.exe')), {
    version: '1.2616.0',
    source: 'versions_dir',
  });

  const flat = nextDir('flat');
  await file(join(flat, 'bin', 'codeagentcli.exe'), 'MZ');
  await file(join(flat, 'bin', 'app', 'manifest.json'), JSON.stringify({ version: '1.2699.3' }));
  assert.deepEqual(readInstalledVersion(join(flat, 'bin', 'codeagentcli.exe')), {
    version: '1.2699.3',
    source: 'manifest',
  });

  // The npm shim hands over node plus its client script: the package.json next
  // to the script is the version source, not the one next to node.exe.
  const npmShim = nextDir('npm-shim');
  const nodeRoot = nextDir('runtime');
  await file(join(nodeRoot, 'package.json'), JSON.stringify({ name: 'node', version: '24.0.0' }));
  assert.deepEqual(readInstalledVersion(join(nodeRoot, 'bin', 'node.exe'), [join(npmShim, 'cli.js')]), {
    version: '',
    source: '',
  });
  await file(join(npmShim, 'package.json'), JSON.stringify({ name: 'codeagent', version: '1.2605.0' }));
  await file(join(npmShim, 'cli.js'), '');
  assert.deepEqual(readInstalledVersion(process.execPath, [join(npmShim, 'cli.js')]), {
    version: '1.2605.0',
    source: 'package_json',
  });
});

test('the capability cache is fingerprint-keyed, expires negatives and never lives in the user .cac directory', async () => {
  const binary = join(nextDir('cache-binary'), 'codeagentcli.exe');
  await file(binary, 'MZ v1');
  const dir = join(root, 'capability-cache');
  const caps = {
    help: 'Usage: codeagent [options]\n\nOptions:\n  --print  Print\n',
    helpOk: true,
    supportsServe: true,
    supportsAuth: true,
    version: '1.2615.02.05',
  };

  const target = fingerprintBinary(binary);
  const record = writeCapabilityCache(target, caps, { dir });
  assert.ok(record);
  assert.equal((await readdir(dir)).filter((name) => name.endsWith('.tmp')).length, 0);
  assert.deepEqual(readCapabilityCache(target, { dir }), {
    help: caps.help,
    helpOk: true,
    supportsServe: true,
    supportsAuth: true,
    version: '1.2615.02.05',
    timedOut: false,
    reason: '',
    probedAt: record.probedAt,
  });

  // A content change (size and mtime) invalidates the record.
  await file(binary, 'MZ v1 upgraded');
  assert.equal(readCapabilityCache(fingerprintBinary(binary), { dir }), null);

  // A rewrite that keeps the size still changes mtime, and the rotation is atomic.
  await file(binary, 'MZ v2 upgraded');
  writeCapabilityCache(fingerprintBinary(binary), caps, { dir });
  await utimes(binary, new Date(), new Date(Date.now() + 10_000));
  assert.equal(readCapabilityCache(fingerprintBinary(binary), { dir }), null);
  const touchedTarget = fingerprintBinary(binary);
  writeCapabilityCache(touchedTarget, caps, { dir });
  writeCapabilityCache(touchedTarget, caps, { dir });
  const cacheFiles = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  assert.equal(cacheFiles.length, 1);
  assert.equal(cacheFiles[0], capabilityCacheFile(touchedTarget, { dir }).split(/[\\/]/).pop());

  // A failed (non-timeout) probe is cached briefly, then expires.
  const failed = { help: '', helpOk: false, supportsServe: false, timedOut: false, reason: 'codeagent_cli_unreachable' };
  const failedRecord = writeCapabilityCache(touchedTarget, failed, { dir });
  assert.equal(readCapabilityCache(touchedTarget, { dir }).helpOk, false);
  assert.equal(readCapabilityCache(touchedTarget, { dir, now: failedRecord.probedAt + 61_000 }), null);
  assert.equal(readCapabilityCacheRecord(touchedTarget, { dir }).helpOk, false);

  // A timeout is stored with the same 60s short TTL, so a machine that stays
  // slow without a restart does not re-probe on every settings-page visit.
  const timeoutRecord = writeCapabilityCache(
    touchedTarget,
    { help: '', helpOk: false, supportsServe: false, timedOut: true, reason: 'native_probe_timeout' },
    { dir },
  );
  assert.ok(timeoutRecord);
  assert.equal(readCapabilityCache(touchedTarget, { dir }).timedOut, true);
  assert.equal(readCapabilityCache(touchedTarget, { dir, now: timeoutRecord.probedAt + 61_000 }), null);
  assert.equal(readCapabilityCacheRecord(touchedTarget, { dir }).timedOut, true);

  const privateDir = capabilityCacheDir({});
  assert.ok(privateDir.includes('clowder-agent-codeagent'));
  assert.doesNotMatch(privateDir, /\.cac([\\/]|$)/i);
  assert.equal(capabilityCacheDir({ CODEAGENT_CAPABILITY_CACHE_DIR: dir }), dir);
});

test('a node-launched CLI fingerprints its client script, so an upgraded script is re-probed', async () => {
  const dir = join(root, 'shim-cache');
  const first = join(nextDir('shim-a'), 'cli.js');
  const second = join(nextDir('shim-b'), 'cli.js');
  await file(first, '');
  await file(second, '');
  const firstTarget = fingerprintBinary(process.execPath, [first]);
  const secondTarget = fingerprintBinary(process.execPath, [second]);
  assert.equal(firstTarget.path, process.execPath);
  assert.equal(firstTarget.scriptPath, first);
  assert.notEqual(capabilityCacheFile(firstTarget, { dir }), capabilityCacheFile(secondTarget, { dir }));

  writeCapabilityCache(firstTarget, { help: 'Options:\n  --print', helpOk: true, supportsServe: true }, { dir });
  assert.ok(readCapabilityCache(firstTarget, { dir }));
  assert.equal(readCapabilityCache(secondTarget, { dir }), null, 'a different script must not share the record');

  await file(first, 'upgraded client script');
  assert.equal(readCapabilityCache(fingerprintBinary(process.execPath, [first]), { dir }), null);
});

test('a timed-out capability probe is short-cached for 60s and retried afterwards', async () => {
  const dir = join(root, 'timeout-cache');
  const marker = join(root, 'timeout-probe-marker');
  const probeLog = join(root, 'timeout-probe.log');
  const script = join(nextDir('timeout-cli'), 'cli.mjs');
  const help =
    'Usage: codeagent [options]\n\nOptions:\n  --print  Print response and exit\n\nCommands:\n  serve  Start the server\n';
  await file(
    script,
    [
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
      "if (process.argv.includes('--help')) {",
      "  appendFileSync(process.env.PROBE_LOG, 'probe\\n');",
      '  if (!existsSync(process.env.TIMEOUT_MARKER)) {',
      "    writeFileSync(process.env.TIMEOUT_MARKER, 'first');",
      '    setInterval(() => {}, 1000);',
      '  } else {',
      `    process.stdout.write(${JSON.stringify(help)});`,
      '  }',
      '}',
    ].join('\n'),
  );
  const baseArgs = [script];
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.PATH,
    TIMEOUT_MARKER: marker,
    PROBE_LOG: probeLog,
  };
  const cacheFile = capabilityCacheFile(fingerprintBinary(process.execPath, baseArgs), { dir });
  const probeCount = async () => {
    const text = await readFile(probeLog, 'utf8');
    return text.split(/\r?\n/).filter(Boolean).length;
  };

  // The first probe hangs past its budget and is short-cached as a timeout.
  const timedOut = await resolveHelpCapabilities(process.execPath, baseArgs, { env, cacheDir: dir, timeoutMs: 600 });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.cacheHit, false);
  assert.equal(existsSync(cacheFile), true);
  assert.equal(await probeCount(), 1);

  // A second call inside the TTL answers from the negative record: no 15s wait.
  const cached = await resolveHelpCapabilities(process.execPath, baseArgs, { env, cacheDir: dir, timeoutMs: 10_000 });
  assert.equal(cached.cacheHit, true);
  assert.equal(cached.timedOut, true);
  assert.equal(await probeCount(), 1);

  // Past the 60s TTL the probe runs again and the warm machine succeeds.
  const record = JSON.parse(await readFile(cacheFile, 'utf8'));
  record.probedAt -= 61_000;
  await writeFile(cacheFile, JSON.stringify(record));
  const recovered = await resolveHelpCapabilities(process.execPath, baseArgs, { env, cacheDir: dir, timeoutMs: 10_000 });
  assert.equal(recovered.cacheHit, false);
  assert.equal(recovered.timedOut, false);
  assert.equal(recovered.helpOk, true);
  assert.equal(recovered.supportsServe, true);
  assert.equal(await probeCount(), 2);

  // From then on the successful record is reused with zero child processes.
  const warm = await resolveHelpCapabilities(process.execPath, baseArgs, { env, cacheDir: dir, timeoutMs: 10_000 });
  assert.equal(warm.cacheHit, true);
  assert.equal(warm.supportsServe, true);
  assert.equal(await probeCount(), 2);
});

test('a stale process PATH falls back to the registry PATH on a non-default drive', { skip: !windows }, async () => {
  const registryInstall = join(root, 'D-ProgramFiles', 'CodeAgentCLI');
  await installLayout(registryInstall);
  const registryExe = join(registryInstall, 'versions', '1.2615.02.05', 'bin', 'codeagentcli.exe');
  const env = {
    ...fakeEnv([nextDir('empty-path')]),
    ProgramFiles: nextDir('no-program-files'),
    LOCALAPPDATA: nextDir('no-local-app-data'),
  };
  assert.equal(
    resolveCommandFile('codeagent', env, { readRegistryPath: () => [registryInstall] }),
    registryExe,
  );
  assert.deepEqual(
    resolveCodeAgentCommand({}, env, { readRegistryPath: () => [registryInstall] }),
    { command: registryExe, args: [] },
  );

  // A PATH hit is authoritative: the registry is never read.
  const onPath = nextDir('on-path');
  await file(join(onPath, 'codeagent.bat'));
  let registryReads = 0;
  const resolved = resolveCommandFile(
    'codeagent',
    { ...env, PATH: onPath, Path: onPath },
    {
      readRegistryPath: () => {
        registryReads++;
        return [registryInstall];
      },
    },
  );
  assert.equal(resolved, join(onPath, 'codeagent.bat'));
  assert.equal(registryReads, 0);

  // The fallback stays scoped to CodeAgent itself.
  assert.equal(resolveCommandFile('dsh', env, { readRegistryPath: () => [registryInstall] }), '');
});

test('the registry PATH is expanded without a shell and cached briefly', () => {
  const env = { CA_HOME: 'D:\\ProgramFiles', SystemRoot: 'C:\\Windows' };
  const receipt =
    'HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %CA_HOME%\\CodeAgentCLI;C:\\Windows\\System32\r\n';
  const value = parseWindowsRegistryPathQuery(receipt);
  assert.equal(value, '%CA_HOME%\\CodeAgentCLI;C:\\Windows\\System32');
  const parsed = readWindowsRegistryPath(env, { now: 1_000_000, readValue: () => value });
  assert.deepEqual(parsed, ['D:\\ProgramFiles\\CodeAgentCLI', 'C:\\Windows\\System32']);

  // Within the TTL the reader is not consulted again (no repeated reg.exe).
  let reads = 0;
  assert.deepEqual(
    readWindowsRegistryPath(env, {
      now: 1_000_010,
      readValue: () => {
        reads++;
        return '';
      },
    }),
    parsed,
  );
  assert.equal(reads, 0);

  // After the TTL it is re-read, and an unknown variable is preserved verbatim.
  assert.deepEqual(
    readWindowsRegistryPath(env, { now: 1_000_000 + 60_001, readValue: () => '%UNKNOWN_VAR%\\bin' }),
    ['%UNKNOWN_VAR%\\bin'],
  );

  // Deterministic fixtures can switch the machine registry off entirely; the
  // switch is a DISABLE flag, so only 1/true turn the fallback off.
  assert.deepEqual(
    readWindowsRegistryPath({ ...env, CODEAGENT_DISABLE_REGISTRY_PATH: '1' }, { now: 2_000_000 }),
    [],
  );
  assert.deepEqual(
    readWindowsRegistryPath({ ...env, CODEAGENT_DISABLE_REGISTRY_PATH: 'true' }, { now: 2_000_001 }),
    [],
  );
  assert.deepEqual(
    readWindowsRegistryPath(
      { ...env, CODEAGENT_DISABLE_REGISTRY_PATH: '0' },
      { now: 2_000_002, readValue: () => 'C:\\Kept' },
    ),
    ['C:\\Kept'],
  );
});
