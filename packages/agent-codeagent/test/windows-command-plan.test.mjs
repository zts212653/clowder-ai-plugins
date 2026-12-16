import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { helpSupportsServe } from '../src/capabilities.mjs';
import { applyDirectCliEnv, resolveCodeAgentCommand, resolveCommandFile, spawnCodeAgent } from '../src/config.mjs';

// These fixtures inject a synthetic PATH; the machine registry PATH must never
// leak a real install into an assertion about the synthetic environment.
process.env.CODEAGENT_DISABLE_REGISTRY_PATH = '1';

// Every fixture below is a private synthetic tree under the test's own temp root.
// PATH is injected as an empty synthetic directory so no machine-wide install is read.
const root = await mkdtemp(join(tmpdir(), 'codeagent-command-plan-'));
const emptyPath = join(root, 'empty-path');
await mkdir(emptyPath, { recursive: true });
const fakeEnv = () => ({ PATH: emptyPath, Path: emptyPath });
after(() => rm(root, { recursive: true, force: true }));

let seq = 0;
test('a versioned Windows launcher gets its own installation root and selected bin in the child only', {
  skip: process.platform !== 'win32',
}, async () => {
  const install = join(root, 'Versioned CLI');
  const bin = join(install, 'versions', '1.2.3', 'bin');
  const shim = join(install, 'codeagent.cmd');
  await file(shim, '@if not defined CLI_INSTALL_DIR exit /b 7\r\n@codeagentcli.exe --version\r\n');
  await file(join(install, 'current.json'), '{"version":"1.2.3"}');
  await file(join(bin, 'app', 'manifest.json'), '{}');
  const exe = join(bin, 'codeagentcli.exe');
  await copyFile(process.execPath, exe);
  const original = install + ';' + join(process.env.SystemRoot, 'System32');
  const env = { SystemRoot: process.env.SystemRoot, Path: original };
  const child = spawnCodeAgent(shim, [], { env, cwd: emptyPath, stdio: 'pipe' });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(env.CLI_INSTALL_DIR, undefined);
  assert.equal(env.Path, original);
  for (const command of [shim, exe, join(install, 'bin', 'codeagent-launcher.exe'), join(install, 'codeagent.exe')]) {
    const scoped = applyDirectCliEnv({ ...env }, command);
    assert.equal(scoped.CLI_INSTALL_DIR, install);
    assert.equal(scoped.Path, bin + ';' + original);
    assert.equal(applyDirectCliEnv(scoped, command).Path, scoped.Path);
  }
  assert.deepEqual(applyDirectCliEnv({ ...env }, join(install, 'unrelated.exe')), env);
});

async function file(path, contents = '') {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, contents);
}

test('a .cmd next to an IDE companion is skipped, while a lone .cmd stays the CLI', async () => {
  const withCompanion = join(root, `cmd-companion-${seq++}`);
  await file(join(withCompanion, 'bin', 'codeagent.cmd'));
  await file(join(withCompanion, 'CodeAgent.exe'));
  const shim = join(withCompanion, 'bin', 'codeagent.cmd');
  assert.equal(resolveCommandFile(shim, fakeEnv()), '');
  // The explicit shim is dropped, so discovery falls back to the bare command name.
  assert.deepEqual(resolveCodeAgentCommand({ command: shim }, fakeEnv()), { command: 'codeagent', args: [] });
  assert.equal(resolveCommandFile('codeagent', fakeEnv()), '');

  const standalone = join(root, `cmd-standalone-${seq++}`);
  await file(join(standalone, 'bin', 'codeagent.cmd'));
  const lone = join(standalone, 'bin', 'codeagent.cmd');
  assert.equal(resolveCommandFile(lone, fakeEnv()), lone);
  assert.deepEqual(resolveCodeAgentCommand({ command: lone }, fakeEnv()), { command: lone, args: [] });
});

test('a nested .bat IDE shell (resources/app.asar) is skipped, and its lone form is usable', async () => {
  const nested = join(root, `bat-nested-${seq++}`);
  await file(join(nested, 'tools', 'bin', 'codeagent.bat'));
  await file(join(nested, 'tools', 'bin', 'resources', 'app.asar'));
  assert.equal(resolveCommandFile(join(nested, 'tools', 'bin', 'codeagent.bat'), fakeEnv()), '');

  const lone = join(root, `bat-lone-${seq++}`);
  await file(join(lone, 'tools', 'bin', 'codeagent.bat'));
  const script = join(lone, 'tools', 'bin', 'codeagent.bat');
  assert.equal(resolveCommandFile(script, fakeEnv()), script);
});

test('a versioned nested install root resolves to the newest bin/codeagentcli.exe with its manifest', async () => {
  const install = join(root, `nested-install-${seq++}`);
  await file(join(install, 'current.json'), JSON.stringify({ version: '1.2616.0' }));
  await file(join(install, 'versions', '1.2616.0', 'bin', 'codeagentcli.exe'));
  await file(join(install, 'versions', '1.2616.0', 'bin', 'app', 'manifest.json'), '{}');
  const expected = join(install, 'versions', '1.2616.0', 'bin', 'codeagentcli.exe');
  assert.deepEqual(resolveCodeAgentCommand({ command: install }, fakeEnv()), { command: expected, args: [] });
  assert.equal(resolveCommandFile(install, fakeEnv()), expected);
});

test('a flat layout whose bin/app lacks manifest.json is not accepted as a CLI', async () => {
  const install = join(root, `flat-no-manifest-${seq++}`);
  await file(join(install, 'bin', 'app', 'placeholder.txt'));
  await file(join(install, 'bin', 'codeagentcli.exe'));
  assert.equal(resolveCommandFile(install, fakeEnv()), '');
});

test('node is only a CodeAgent entry when its absolute script exists; bad paths never fall through', async () => {
  const script = join(root, `shim-${seq++}.js`);
  await file(script);
  assert.deepEqual(resolveCodeAgentCommand({ command: 'node.exe', args: [script] }, fakeEnv()), {
    command: 'node.exe',
    args: [script],
  });
  assert.throws(
    () => resolveCodeAgentCommand({ command: 'node.exe', args: [join(root, 'missing.js')] }, fakeEnv()),
    /codeagent_cli_entry_missing/,
  );
  assert.throws(
    () => resolveCodeAgentCommand({ command: 'node', args: ['shim.js'] }, fakeEnv()),
    /codeagent_cli_entry_missing/,
  );
  assert.throws(
    () => resolveCodeAgentCommand({ command: 'node.exe', args: [] }, fakeEnv()),
    /codeagent_cli_entry_missing/,
  );
});

test('foreign command strings and invalid paths stay themselves and never cross-resolve', async () => {
  assert.deepEqual(resolveCodeAgentCommand({ command: 'dsh', args: ['chat'] }, fakeEnv()), {
    command: 'dsh',
    args: ['chat'],
  });
  assert.equal(resolveCommandFile('dsh', fakeEnv()), '');
  const missing = join(root, `nope-${seq++}`, 'codeagent.cmd');
  assert.deepEqual(resolveCodeAgentCommand({ command: missing }, fakeEnv()), { command: missing, args: [] });
  assert.equal(resolveCommandFile(missing, fakeEnv()), '');
  assert.equal(resolveCommandFile(join(root, `empty-dir-${seq++}`), fakeEnv()), '');
});

test('CodeAgentCLI install roots are probed when the shim is not on PATH', async () => {
  const programFiles = join(root, `program-files-${seq++}`);
  const installAllUsers = join(programFiles, 'CodeAgentCLI');
  await file(join(installAllUsers, 'codeagent.bat'));
  const allUsersEnv = {
    ...fakeEnv(),
    ProgramFiles: programFiles,
    LOCALAPPDATA: join(root, `local-empty-${seq++}`),
  };
  assert.equal(
    resolveCommandFile('codeagent', allUsersEnv),
    join(installAllUsers, 'codeagent.bat'),
    'Program Files CodeAgentCLI shim resolves without PATH',
  );
  assert.deepEqual(resolveCodeAgentCommand({}, allUsersEnv), {
    command: join(installAllUsers, 'codeagent.bat'),
    args: [],
  });

  const localAppData = join(root, `local-${seq++}`);
  const installPerUser = join(localAppData, 'Programs', 'CodeAgentCLI');
  await file(join(installPerUser, 'codeagent.bat'));
  const perUserEnv = {
    ...fakeEnv(),
    ProgramFiles: join(root, `program-files-empty-${seq++}`),
    LOCALAPPDATA: localAppData,
  };
  assert.equal(
    resolveCommandFile('codeagent', perUserEnv),
    join(installPerUser, 'codeagent.bat'),
    'per-user LOCALAPPDATA Programs CodeAgentCLI shim resolves without PATH',
  );
  // A non-CodeAgent command never probes the CodeAgentCLI roots.
  assert.equal(resolveCommandFile('dsh', allUsersEnv), '');
});

test('serve capability is only projected when the CLI help lists the serve command', () => {
  const cliOnly = 'Usage: codeagent [options]\n\nCommands:\n  auth       Manage login\n  models     List models\n';
  assert.equal(helpSupportsServe(cliOnly), false);
  assert.equal(helpSupportsServe('Usage: codeagent [options]\n\nCommands:\n  serve      Start server\n  auth       Manage login\n'), true);
});
