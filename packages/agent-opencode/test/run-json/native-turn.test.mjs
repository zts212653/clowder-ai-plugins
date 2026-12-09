import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const manifest = JSON.parse(await readFile(new URL('../../agent-adapter-v2.json', import.meta.url), 'utf8'));
const runJson = manifest.adapters.find(({ id }) => id === 'opencode-run-json');
const command = runJson.launchPlan.find(({ id }) => id === 'turn').executable.command;
const helper = fileURLToPath(new URL('../../' + command, import.meta.url));

test('signed OpenCode helper waits for the recorded launch and passes the staged image to native CLI', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-native-helper-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const isolatedHelper = join(root, 'run-json-helper.mjs');
  await copyFile(helper, isolatedHelper);
  const fixture = join(root, 'fixture.mjs');
  const inputPath = join(root, 'input.json');
  const startedPath = join(root, 'started');
  const image = join(root, '0.png');
  await writeFile(
    fixture,
    [
      "import { readFile, writeFile } from 'node:fs/promises';",
      'const args = process.argv.slice(2);',
      "if (args.includes('--version')) console.log('opencode v2.4.3');",
      "else if (args.includes('--help')) console.log('--standalone --auto');",
      'else {',
      "  const config = JSON.parse(await readFile(process.env.OPENCODE_CONFIG, 'utf8'));",
      "  const body = await readFile(config.instructions[0], 'utf8');",
      '  await writeFile(' + JSON.stringify(startedPath) + ', body);',
      "  if (args[args.indexOf('--file') + 1] !== " +
        JSON.stringify(image) +
        " || args.at(-1) !== 'frozen prompt') process.exit(5);",
      "  console.log(JSON.stringify({ type: 'text', sessionID: 'ses_expected', part: { type: 'text', text: 'done' } }));",
      '}',
    ].join('\n'),
  );
  await writeFile(
    inputPath,
    JSON.stringify({
      command: process.execPath,
      args: [fixture],
      workspace: root,
      hostHome: root,
      runHome: root,
      instructions: 'role',
      workspaceInstructions: 'workspace',
      prompt: 'frozen prompt',
      messageImagePaths: [image],
    }),
  );
  const child = spawn(process.execPath, [isolatedHelper], {
    env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: inputPath },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exit = once(child, 'exit');
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const lines = createInterface({ input: child.stdout });
  const frames = lines[Symbol.asyncIterator]();
  const prepared = await frames.next();
  assert.deepEqual(JSON.parse(prepared.value), {
    type: 'opencode_prepared_input',
    instructions: 'role\n\nworkspace',
  });
  await assert.rejects(access(startedPath), { code: 'ENOENT' });
  child.stdin.end(JSON.stringify({ prompt: 'frozen prompt' }) + '\n');
  const native = JSON.parse((await frames.next()).value);
  assert.equal(native.part.text, 'done');
  assert.equal(native.sessionID, 'ses_expected');
  assert.deepEqual(await exit, [0, null]);
});

test('signed OpenCode helper admits only the exact available session in its workspace', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-native-resume-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'opencode');
  await mkdir(state);
  const path = join(state, 'opencode.db');
  const db = new DatabaseSync(path);
  db.exec(
    'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER)',
  );
  const insert = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)');
  const now = Date.now();
  insert.run('ses_correctFixture', root, now, null, null);
  insert.run('ses_occupiedFixture', root, now, now, null);
  insert.run('ses_foreignFixture', tmpdir(), now, null, null);
  db.close();
  const verify = async (nativeSessionId) => {
    const file = join(root, nativeSessionId + '.json');
    await writeFile(
      file,
      JSON.stringify({
        workspace: root,
        hostHome: root,
        nativeSessionId,
        nativeEnvironment: { XDG_DATA_HOME: root },
      }),
    );
    const { stdout } = await promisify(execFile)(process.execPath, [helper, 'check'], {
      env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: file },
      windowsHide: true,
      timeout: 5000,
    });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await verify('ses_correctFixture'), {
    type: 'opencode_resume_ready',
  });
  assert.deepEqual(await verify('ses_occupiedFixture'), {
    type: 'opencode_launch_error',
    code: 'session_busy',
  });
  for (const id of ['ses_foreignFixture', 'ses_missingFixture'])
    assert.deepEqual(await verify(id), {
      type: 'opencode_launch_error',
      code: 'resume_unavailable',
    });
});

test(
  'the signed helper refuses read-only startup over a machine OpenCode policy',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-managed-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const policy = join(root, 'opencode');
    await mkdir(policy);
    await writeFile(join(policy, 'opencode.json'), '{"fixture":true}');
    const file = join(root, 'input.json');
    await writeFile(
      file,
      JSON.stringify({
        hostHome: root,
        readOnly: true,
        nativeEnvironment: { PROGRAMDATA: root, XDG_DATA_HOME: root },
      }),
    );
    const { stdout } = await promisify(execFile)(process.execPath, [helper], {
      env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: file },
      windowsHide: true,
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(stdout), { type: 'opencode_launch_error', code: 'opencode_managed_permission' });
  },
);
