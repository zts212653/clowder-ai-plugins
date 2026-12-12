import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import adapter from '../src/adapter.mjs';
import { openPlannedDsh } from '../src/planned-acp.mjs';

for (const [mode, outcome] of ['probe', 'completed turn'].flatMap(mode =>
  ['confirmed', 'cancelled', 'job-still-live'].map(outcome => [mode, outcome]))) {
  test('a DSH ' + mode + ' that does not close cooperatively waits for Job retirement: ' + outcome, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signal = new AbortController();
    const stdout = new PassThrough();
    const inputEnded = Promise.withResolvers();
    const nativeExit = Promise.withResolvers();
    const retirement = Promise.withResolvers();
    const ready = { event: 'ready', nativeSessionId: 'saved-dsh' };
    let terminations = 0;
    const opening = openPlannedDsh({
      async openProcess() {
        stdout.write(JSON.stringify(ready) + '\n');
        return {
          stdout,
          stderr: [],
          exit: (async function* () { yield await nativeExit.promise; })(),
          async endInput() { inputEnded.resolve(); },
          async terminate() {
            terminations += 1;
            await retirement.promise;
            stdout.end();
            nativeExit.resolve({ code: null, signal: 'SIGTERM' });
          },
        };
      },
    }, 'dsh-session', mode === 'probe' ? 'saved-acp-open' : 'saved-acp-turn', signal.signal);
    const result = mode === 'probe' ? opening : opening.then(async ({ acp, ...status }) => {
      await acp.release({ retireStalled: true });
      signal.signal.throwIfAborted();
      return status;
    });
    let settled = false;
    const observed = result.then(
      (value) => { settled = true; return { value }; },
      (error) => { settled = true; return { error }; },
    );
    t.after(() => {
      stdout.end();
      nativeExit.resolve({ code: null, signal: 'SIGTERM' });
      retirement.resolve();
    });
    await inputEnded.promise;
    assert.equal(terminations, 0);
    t.mock.timers.tick(12_000);
    await setImmediate();
    assert.equal(terminations, 1, 'a stalled close must hand retirement to Host');
    assert.equal(settled, false, 'the binding requires confirmed retirement');
    if (outcome === 'cancelled') signal.abort();
    if (outcome === 'job-still-live') retirement.reject(new Error('Native process tree is still active'));
    else retirement.resolve();
    const afterRetirement = await observed;
    if (outcome === 'confirmed') assert.deepEqual(afterRetirement, { value: ready });
    else if (outcome === 'cancelled') assert.equal(afterRetirement.error.name, 'AbortError');
    else assert.match(afterRetirement.error.message, /Native process tree is still active/);
    assert.equal(terminations, 1);
  });
}

test('declared DSH ACP reopens the exact session and admits only recorded per-turn inputs', { timeout: 20_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'planned-dsh-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const installation = join(root, 'fixture-dsh');
  await mkdir(join(installation, 'lib'), { recursive: true });
  await writeFile(join(installation, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', version: '0.2.2-rc.5', type: 'module',
  }));
  const fixture = join(installation, 'lib', 'bin.js');
  await writeFile(fixture, ACP);
  const image = join(root, 'image.png');
  await writeFile(image, 'dsh staged image');
  const helper = fileURLToPath(new URL('../src/native-helper.mjs', import.meta.url));
  const actions = adapter.create().start().actions;
  const exitStates = [];
  const declared = [];
  const context = { signal: t.signal, nativeRuntime: {
    prepare: async () => ({ profileHome: root, carrier: 'acp' }),
    async recordPreparedInput(value) { declared.push(value); },
    async openProcess({ hostSessionId, planId }) {
      const index = exitStates.push(false) - 1;
      const runHome = join(root, 'run-' + index);
      await mkdir(runHome);
      const metadataFile = join(runHome, 'input.json');
      const nativeSessionId = planId === 'saved-acp-turn' || hostSessionId === 'resume' ? 'exact-session'
        : hostSessionId === 'wrong' ? 'foreign-session' : undefined;
      await writeFile(metadataFile, JSON.stringify({
        command: process.execPath, args: [fixture, '--profile', 'acp'], registeredAcp: { cwd: root, environment: {} },
        workspace: root, profileHome: root, runHome, nativeSessionId, instructions: 'Native identity',
        prompt: 'Frozen input', messageImagePaths: planId === 'saved-acp-turn' ? [image] : [],
        acpMcpServers: [{ name: 'local-tools' }], systemPrompt: 'Turn instructions',
        localSession: planId === 'saved-acp-list' ? { limit: 4 } : { sessionId: hostSessionId },
      }));
      const mode = planId === 'saved-acp-list' || planId === 'saved-acp-inspect' ? 'history' : planId.slice(10);
      const child = spawn(process.execPath, [helper, mode], {
        env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: metadataFile },
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      const closed = once(child, 'close');
      return {
        stdout: child.stdout, stderr: child.stderr,
        exit: (async function* () { const [code, signal] = await closed; yield { code, signal }; })(),
        async write(chunk) { child.stdin.write(chunk); },
        async writeFrozenInput() {
          assert.equal(declared.length, 1);
          child.stdin.write(JSON.stringify({ prompt: 'Frozen input' }) + '\n');
        },
        async endInput() { child.stdin.end(); },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await closed;
          exitStates[index] = true;
        },
      };
    },
  } };
  const instructions = 'Native identity';
  const opened = await actions.openSession({ sessionId: 'new', instructions }, context);
  assert.deepEqual(opened, {
    ok: true, inputAvailable: false, binding: { state: 'bound', nativeSessionId: 'exact-session' },
  });
  const turn = actions.startTurn({ sessionId: 'new', invocationId: 'turn-1', prompt: 'Frozen input' }, context);
  assert.deepEqual((await turn.next()).value, {
    type: 'output', text: 'Native identity\n\nTurn instructions\n\nFrozen input',
  });
  assert.deepEqual((await turn.next()).value, { type: 'done', outcome: 'completed' });
  assert.ok(exitStates.every(Boolean));
  await turn.return();
  assert.deepEqual(declared, [{
    nativeInstructions: instructions, appendInstructions: 'Turn instructions', declaredServerNames: ['local-tools'],
  }]);
  assert.equal((await actions.openSession({ sessionId: 'resume', instructions, resume: { nativeSessionId: 'exact-session' } }, context)).ok, true);
  assert.equal((await actions.openSession({ sessionId: 'wrong', instructions, resume: { nativeSessionId: 'foreign-session' } }, context)).code, 'resume_unavailable');
  const list = await actions.listLocalSessions({ sessionId: 'list', limit: 4 }, context);
  assert.deepEqual(list.sessions.map(({ sessionId, projectPath }) => [sessionId, projectPath]), [
    ['exact-session', root], ['normalizable-session', root],
  ]);
  const history = await actions.inspectLocalSession({ sessionId: 'exact-session' }, context);
  assert.equal(history.sessionId, 'exact-session');
  assert.equal(history.projectPath, root);
  for (const sessionId of ['foreign-session', 'traversal-session', 'uri-session']) {
    const denied = await actions.inspectLocalSession({ sessionId }, context);
    assert.equal(denied.ok, false);
  }
  assert.ok(exitStates.every(Boolean));
});

const ACP = [
  'import { createInterface } from "node:readline";',
  'const send = (frame) => console.log(JSON.stringify({jsonrpc:"2.0",...frame}));',
  'for await (const line of createInterface(process.stdin)) {',
  '  const {id,method,params} = JSON.parse(line); let result;',
  '  if (method === "initialize") result = {agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}, list:{}, close:{}}}};',
  '  if (method === "session/new" || method === "session/resume") result = {sessionId:"exact-session"};',
  '  if (method === "session/list") {',
  '    const cwd = process.platform === "win32" ? "/" + params.cwd.replaceAll("\\\\", "/") : params.cwd;',
  '    result = params.cursor ? {sessions:[{sessionId:"exact-session",cwd},{sessionId:"normalizable-session",cwd:cwd+"/./"}]}',
  '      : {nextCursor:"second",sessions:[{sessionId:"exact-session",cwd:cwd+"-other"},{sessionId:"foreign-session",cwd:cwd+"/sub"},',
  '        {sessionId:"traversal-session",cwd:cwd+"/child/.."},{sessionId:"uri-session",cwd:"file://"+cwd}]};',
  '  }',
  '  if (method === "session/prompt") {',
  '    if (params.sessionId !== "exact-session" || params.prompt[1]?.data !== Buffer.from("dsh staged image").toString("base64")) process.exit(9);',
  '    send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:params.prompt[0].text}}}});',
  '    result = {stopReason:"end_turn"};',
  '  }',
  '  if (id !== undefined) send({id,result:result ?? {}});',
  '}',
].join('\n');
