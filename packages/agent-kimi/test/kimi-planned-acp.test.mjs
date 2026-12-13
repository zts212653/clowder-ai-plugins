import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import adapter from '../src/adapter.mjs';

const helper = fileURLToPath(new URL('../dist/native-helper.mjs', import.meta.url));
const nativeId = 'session_a76d7c08-6819-4981-9312-1504d33c2124';
const forkId = 'session_442b462a-53e2-450b-988a-6aa45f8756d3';
const instructions = 'fixture Kimi role';
const prompt = 'fixture ACP prompt';
const shim = [
  "import { appendFile, mkdir, readFile } from 'node:fs/promises';",
  "import { createHash } from 'node:crypto';",
  "import { basename, dirname, join } from 'node:path';",
  "import { createInterface } from 'node:readline';",
  "function send(value) { console.log(JSON.stringify({jsonrpc:'2.0', ...value})); }",
  'const nativeId = ' + JSON.stringify(nativeId) + ';',
  'const forkId = ' + JSON.stringify(forkId) + ';',
  'let workspace;',
  'let mcp;',
  'let pendingLedger;',
  'let sessionClosed = false;',
  'for await (const line of createInterface({input:process.stdin})) {',
  '  const {id,method,params} = JSON.parse(line);',
  "  if (method === 'initialize') send({id,result:{agentCapabilities:{mcpCapabilities:{http:true},sessionCapabilities:{fork:{},close:{}}}}});",
  "  if (method === 'session/new' || method === 'session/load') {",
  '    workspace = params.cwd;',
  '    mcp = params.mcpServers[0];',
  "    send({id,result:{sessionId:params.sessionId ?? nativeId,configOptions:[{id:'model',currentValue:'fixture-model'}]}});",
  '  }',
  "  if (method === 'session/fork') send({id,result:{sessionId:forkId}});",
  "  if (method === 'session/set_model') send({id,result:{}});",
  "  if (method === 'session/close') {",
  "    if (process.argv.includes('--delayed-close')) await new Promise(resolve => setTimeout(resolve, 2600));",
  "    if (process.argv.includes('--reject-close')) send({id,error:{code:-32603,message:'fixture close failed'}});",
  '    else { sessionClosed = true; send({id,result:{}}); }',
  '  }',
  "  if (method !== 'session/prompt') continue;",
  '  let text = params.prompt[0].text;',
  "  if (process.env.KIMI_CODE_TRUST_WORKSPACE === '1' && !mcp) {",
  "    const {mcpServers} = JSON.parse(await readFile(join(workspace,'.kimi-code','mcp.json'),'utf8'));",
  "    const enabled = Object.keys(mcpServers).filter((name) => mcpServers[name].enabled !== false);",
  "    if (enabled.length !== 1 || !enabled[0].startsWith('member_') || mcpServers.foreign.enabled !== false) throw Error('unexpected scoped MCP');",
  "    text = 'fixture Kimi role via one scoped MCP';",
  "  }",
  '  if (mcp) {',
  "    const response = await fetch(mcp.url,{method:'POST',headers:{...Object.fromEntries(mcp.headers.map(({name,value})=>[name,value])),accept:'application/json,text/event-stream','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:12,method:'tools/call',params:{name:'write_workspace_file',arguments:{path:'approved.txt',content:'exact bytes'}}})});",
  '    text = (await response.json()).result?.content[0].text;',
  '  }',
  "  send({method:'session/update',params:{sessionId:nativeId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});",
  "  if (!mcp && process.env.KIMI_CODE_TRUST_WORKSPACE !== '1') {",
  "    pendingLedger = text.startsWith('fixture Kimi role') ? {type:'context.append_message',role:'assistant',text}",
  "      : {type:'turn.ended',reason:'failed',error:{message:'fixture quota limit',details:{statusCode:429}}};",
  '  }',
  "  send({id,result:{stopReason:'end_turn'}});",
  "  if (pendingLedger?.type === 'context.append_message' && process.argv.includes('--late-usage')) {",
  '    await new Promise((resolve) => setTimeout(resolve, 40));',
  "    send({method:'session/update',params:{sessionId:forkId,update:{sessionUpdate:'usage_update',used:8000,size:16000}}});",
  "    send({method:'session/update',params:{sessionId:nativeId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ignored late output'}}}});",
  "    send({method:'session/update',params:{sessionId:nativeId,update:{sessionUpdate:'usage_update',used:42,size:8192}}});",
  '  }',
  '}',
  'if (sessionClosed && pendingLedger) {',
  "  const key = basename(workspace) + '_' + createHash('sha256').update(workspace).digest('hex').slice(0,12);",
  "  const path = join(process.env.KIMI_CODE_HOME,'sessions','wd_'+key,nativeId,'agents','main','wire.jsonl');",
  '  await mkdir(dirname(path),{recursive:true});',
  "  if (process.argv.includes('--stalled-exit')) pendingLedger = { type: 'turn.ended', reason: 'completed' };",
  "  if (!process.argv.includes('--stalled-no-commit')) await appendFile(path, JSON.stringify(pendingLedger)+'\\n');",
  "  if (process.argv.some(arg => arg.startsWith('--stalled-'))) await new Promise(resolve => setTimeout(resolve, 15000));",
  '}',
].join('\n');

test('signed ACP starts after F299, loads the exact ID, reports terminal ledger failure, and forks the admitted fresh source', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-planned-acp-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const profileHome = join(root, 'profile');
  const nativeHome = join(root, 'native');
  const native = join(root, 'kimi-fixture.mjs');
  await Promise.all([workspace, profileHome, nativeHome].map((directory) => mkdir(directory)));
  await writeFile(native, shim);
  await writeFile(join(nativeHome, 'config.toml'), 'default_model = "fixture-model"\n');
  let exact;
  let prepared;
  let closeFixture;
  let launches = 0;
  const runtime = {
    async prepare() { return { carrier: 'acp' }; },
    async recordPreparedInput(value) { prepared = value; },
    async openProcess({ planId }) {
      prepared = undefined;
      const runHome = join(root, String(++launches));
      await mkdir(runHome);
      const descriptor = join(runHome, 'input.json');
      await writeFile(descriptor, JSON.stringify({
        command: process.execPath,
        args: closeFixture ? [native, closeFixture] : [
          native, '--late-usage', ...(process.platform === 'win32' && !exact ? ['--delayed-close'] : []),
        ],
        nativeConfigurationHome: nativeHome, accountMode: 'native',
        accountRevision: 'native-revision', workspace, runHome, profileHome, prompt,
        instructions: planId === 'kimi-acp-fork' ? undefined : instructions,
        nativeSessionId: exact, model: 'fixture-model', brand: { displayName: 'Fixture' }, role: 'kimi',
        profileSettings: { mcpSupport: false }, profileOwner: { userId: 'owner', threadId: 'thread' },
        executionPreferences: { configurationSource: 'native_tool' },
      }));
      const mode = { 'kimi-acp-open': 'acp-check', 'kimi-acp-turn': 'acp-turn', 'kimi-acp-fork': 'acp-fork' }[planId];
      assert.ok(mode, planId);
      const child = spawn(process.execPath, [helper, mode], {
        env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: descriptor },
        stdio: ['pipe','pipe','pipe'], windowsHide: true,
      });
      const result = once(child, 'close');
      t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await result; });
      return {
        stdout: child.stdout, stderr: child.stderr,
        exit: (async function* () { const [code, signal] = await result; yield { code, signal }; })(),
        async writeFrozenInput() {
          assert.equal(prepared.nativeInstructions, exact ? '' : instructions);
          child.stdin.write(JSON.stringify({ prompt }) + '\n');
        },
        async endInput() { child.stdin.end(); },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await result;
        },
      };
    },
  };
  const worker = adapter.create().start().actions;
  const context = { nativeRuntime: runtime, signal: t.signal };
  const fresh = await worker.openSession({ sessionId: 'fresh', instructions }, context);
  assert.equal(fresh.binding.state, 'pending_first_input');
  const first = await Array.fromAsync(worker.startTurn({ sessionId: 'fresh', invocationId: 'invoke-1', prompt }, context));
  assert.deepEqual(first, [
    { type: 'native_bound', nativeSessionId: nativeId },
    { type: 'output', text: instructions + '\n\n' + prompt },
    { type: 'done', outcome: 'completed', messageUsage: { contextUsedTokens: 42, contextWindowSize: 8192 } },
  ]);
  const workspaceKey = 'wd_workspace_' + createHash('sha256').update(workspace).digest('hex').slice(0, 12);
  const firstLedger = await readFile(join(nativeHome, 'sessions', workspaceKey, nativeId, 'agents', 'main', 'wire.jsonl'), 'utf8');
  assert.deepEqual(JSON.parse(firstLedger), { type: 'context.append_message', role: 'assistant', text: instructions + '\n\n' + prompt });
  exact = nativeId;
  const stored = await readFile(join(profileHome, 'fork-sources', nativeId), 'utf8');
  assert.match(stored, /native-revision/);
  assert.deepEqual(await worker.fork({ sessionId: nativeId }, context), {
    sourceRuntimeSessionId: nativeId, forkedRuntimeSessionId: forkId,
  });
  const reopened = await worker.openSession({ sessionId: 'resume', instructions, resume: { nativeSessionId: nativeId } }, context);
  assert.deepEqual(reopened, { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
  const resumed = await Array.fromAsync(worker.startTurn({ sessionId: 'resume', invocationId: 'invoke-2', prompt }, context));
  assert.equal(resumed[0].text, prompt);
  assert.match(resumed[1].detail, /fixture quota limit.*HTTP 429/);
  assert.deepEqual(resumed.at(-1), { type: 'done', outcome: 'failed', errorCode: 'prompt_failure' });
  await t.test('Windows retires a stalled native exit only after this turn has a durable completion', { skip: process.platform !== 'win32' }, async () => {
    closeFixture = '--stalled-exit';
    const events = await Array.fromAsync(worker.startTurn({ sessionId: 'resume', invocationId: 'drain', prompt }, context));
    assert.deepEqual(events, [{ type: 'output', text: prompt }, { type: 'done', outcome: 'completed' }]);
  });
  await t.test('Windows does not reuse the previous completion for a stalled turn without new evidence', { skip: process.platform !== 'win32' }, async () => {
    closeFixture = '--stalled-no-commit';
    await assert.rejects(
      Array.fromAsync(worker.startTurn({ sessionId: 'resume', invocationId: 'unproven', prompt }, context)),
      /Kimi ACP session close failed/,
    );
  });
  await t.test('an advertised close rejection fails the turn after partial output', async () => {
    closeFixture = '--reject-close';
    const events = [];
    await assert.rejects(async () => {
      for await (const event of worker.startTurn({ sessionId: 'resume', invocationId: 'invoke-3', prompt }, context)) {
        events.push(event);
      }
    }, /Kimi ACP session close failed/);
    assert.deepEqual(events, [{ type: 'output', text: prompt }]);
  });
});

async function startAcpWithOwnedExit(t, frames = [], resume = undefined) {
  const exit = Promise.withResolvers();
  const offered = Promise.withResolvers();
  const inputWritten = Promise.withResolvers();
  const abort = new AbortController();
  t.after(() => exit.resolve({ code: 0 }));
  const record = (value) => Buffer.from(JSON.stringify(value) + '\n');
  const worker = adapter.create().start().actions;
  const context = {
    signal: abort.signal,
    nativeRuntime: {
      async prepare() { return { carrier: 'acp' }; },
      async recordPreparedInput() {},
      async openProcess({ planId }) {
        if (planId === 'kimi-acp-open') {
          assert.ok(resume, 'a fresh ACP turn must not start an additional check process');
          return {
            stdout: [record({ event: 'acp_session', nativeSessionId: resume })],
            stderr: [],
            exit: [{ code: 0 }],
            async terminate() {},
          };
        }
        assert.equal(planId, 'kimi-acp-turn');
        return {
          stdout: (async function* () {
            yield record({ event: 'acp_bound', nativeSessionId: nativeId });
            for (const frame of frames) {
              if (frame.kind === 'terminal') offered.resolve();
              yield record({ event: 'acp_frame', frame });
            }
          })(),
          stderr: [],
          exit: (async function* () { yield await exit.promise; })(),
          async writeFrozenInput() { inputWritten.resolve(); },
          async endInput() {},
          async terminate() { await exit.promise; },
        };
      },
    },
  };
  await worker.openSession({
    sessionId: 'fixture', instructions, ...(resume && { resume: { nativeSessionId: resume } }),
  }, context);
  const turn = worker.startTurn({ sessionId: 'fixture', invocationId: 'invoke-1', prompt }, context);
  if (!resume) {
    assert.deepEqual(await turn.next(), {
      done: false, value: { type: 'native_bound', nativeSessionId: nativeId },
    });
  }
  return { turn, exit, offered, inputWritten, abort };
}

const acpText = (text) => ({
  kind: 'update',
  update: { sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});

test('planned Kimi ACP waits for the owned exit before publishing the first terminal', async (t) => {
  const { turn, exit, offered } = await startAcpWithOwnedExit(t, [
    acpText('answer'),
    { kind: 'terminal', stopReason: 'end_turn', finalResponse: true },
    acpText('late output'),
  ]);
  assert.deepEqual(await turn.next(), { done: false, value: { type: 'output', text: 'answer' } });
  let published = false;
  const terminal = turn.next().then((result) => { published = true; return result; });
  await offered.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(published, false, 'a live Job must keep the terminal pending');

  exit.resolve({ code: 0 });
  assert.deepEqual(await terminal, { done: false, value: { type: 'done', outcome: 'completed' } });
  assert.equal((await turn.next()).done, true);
});

test('planned Kimi ACP Stop settles a nonzero exit only after verified retirement', async (t) => {
  const { turn, exit, inputWritten, abort } = await startAcpWithOwnedExit(t, [], nativeId);
  let published = false;
  const terminal = turn.next().then((result) => { published = true; return result; });
  await inputWritten.promise;
  abort.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(published, false, 'Stop must not publish while the owned Job is live');

  exit.resolve({ code: null, signal: 'SIGTERM' });
  assert.deepEqual(await terminal, { done: false, value: { type: 'done', outcome: 'cancelled' } });
  assert.equal((await turn.next()).done, true);
});

test('planned Kimi ACP Stop before frozen input closes the fresh Job without delivering input', async (t) => {
  const { turn, exit, inputWritten, abort } = await startAcpWithOwnedExit(t);
  abort.abort();
  let written = false;
  void inputWritten.promise.then(() => { written = true; });
  let published = false;
  const terminal = turn.next().then((result) => { published = true; return result; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(written, false);
  assert.equal(published, false);

  exit.resolve({ code: null, signal: 'SIGTERM' });
  assert.deepEqual(await terminal, { done: false, value: { type: 'done', outcome: 'cancelled' } });
  assert.equal((await turn.next()).done, true);
});

test('planned Kimi ACP accepts TERM and KILL supervisor statuses only on Unix after Stop', async (t) => {
  for (const code of [143, 137]) {
    const { turn, exit, inputWritten, abort } = await startAcpWithOwnedExit(t, [], nativeId);
    const next = turn.next();
    await inputWritten.promise;
    abort.abort();
    if (process.platform === 'win32') {
      const failure = assert.rejects(next, /Kimi ACP did not settle its turn/);
      exit.resolve({ code, signal: null });
      await failure;
      continue;
    }
    exit.resolve({ code, signal: null });
    assert.deepEqual(await next, { done: false, value: { type: 'done', outcome: 'cancelled' } });
    assert.equal((await turn.next()).done, true);
  }
});

test('planned Kimi ACP preserves unrelated nonzero and unconfirmed retirement failures', async (t) => {
  await t.test('a nonzero process may not publish a completed terminal', async (t) => {
    const { turn, exit } = await startAcpWithOwnedExit(t, [
      acpText('answer'),
      { kind: 'terminal', stopReason: 'end_turn', finalResponse: true },
    ]);
    assert.equal((await turn.next()).value.text, 'answer');
    const failure = assert.rejects(turn.next(), /Kimi ACP did not settle its turn/);
    exit.resolve({ code: 1 });
    await failure;
  });
  await t.test('a concurrent Stop does not turn a numeric failure into cancelled', async (t) => {
    const { turn, exit, inputWritten, abort } = await startAcpWithOwnedExit(t, [], nativeId);
    const failure = assert.rejects(turn.next(), /Kimi ACP did not settle its turn/);
    await inputWritten.promise;
    abort.abort();
    exit.resolve({ code: 1, signal: null });
    await failure;
  });
  await t.test('Stop may not publish cancelled when retirement is unconfirmed', async (t) => {
    const { turn, exit, inputWritten, abort } = await startAcpWithOwnedExit(t);
    const failure = assert.rejects(turn.next(), /Kimi provider Job exit is unconfirmed/);
    await inputWritten.promise;
    abort.abort();
    exit.reject(new Error('Kimi provider Job exit is unconfirmed'));
    await failure;
  });
});

test('scoped OAuth ACP keeps the original account home while staging a sole approved MCP in a private workspace', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-scoped-acp-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nativeHome = join(root, 'native');
  const runHome = join(root, 'run');
  const native = join(root, 'kimi-fixture.mjs');
  const descriptor = join(root, 'input.json');
  await Promise.all([mkdir(nativeHome), mkdir(runHome)]);
  const sourceConfig = [
    '[models."fixture-model"]', 'provider = "native"', 'model = "fixture-code"',
    '[providers.native]', 'type = "kimi"', '[providers.native.oauth]', 'storage = "file"', 'key = "oauth/kimi"',
  ].join('\n');
  await writeFile(join(nativeHome, 'config.toml'), sourceConfig);
  await writeFile(join(nativeHome, 'mcp.json'), '{"mcpServers":{"foreign":{"command":"unavailable"}}}');
  await writeFile(native, shim);
  await writeFile(descriptor, JSON.stringify({
    command: process.execPath, args: [native, 'acp'], registeredAcp: { cwd: root },
    nativeConfigurationHome: nativeHome, accountMode: 'oauth', runHome, profileHome: root,
    model: 'fixture-model', workspace: root, prompt, instructions,
    scopedMemberMcp: { name: 'approved', command: process.execPath, args: [], cwd: root, env: { CAT_CAFE_CREDENTIAL_FILE: 'fixture-turn-file' } },
  }));
  const child = spawn(process.execPath, [helper, 'scope-acp-turn'], {
    env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: descriptor }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
  const records = readNdjson(child.stdout);
  const { value: ready } = await records.next();
  assert.equal(ready.event, 'acp_bound');
  assert.equal(ready.nativeModel, 'fixture-code');
  assert.match(ready.nativeInstructions, /disallowedTools: \["select_tools"\]/);
  const [name] = ready.declaredServerNames;
  assert.match(name, /^member_[a-f0-9]+$/);
  const { mcpServers } = JSON.parse(await readFile(join(runHome, 'workspace', '.kimi-code', 'mcp.json'), 'utf8'));
  assert.deepEqual(mcpServers[name].env, { CAT_CAFE_CREDENTIAL_FILE: 'fixture-turn-file' });
  assert.equal(mcpServers.foreign.enabled, false);
  child.stdin.end(JSON.stringify({ prompt }) + '\n');
  const frames = await Array.fromAsync(records);
  assert.equal(frames[0].frame.update.update.content.text, 'fixture Kimi role via one scoped MCP');
  assert.equal(frames.at(-1).frame.stopReason, 'end_turn');
  assert.equal((await closed)[0], 0);
  assert.equal(await readFile(join(nativeHome, 'config.toml'), 'utf8'), sourceConfig);
});

test('Kimi workspace ACP binds a private carrier and writes only the exact file approved through the Host bridge', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-workspace-acp-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const profileHome = join(root, 'kimi-native-execution', 'a'.repeat(64));
  const nativeHome = join(root, 'native');
  const native = join(root, 'kimi-fixture.mjs');
  const effectGuard = join(root, 'effect-guard.mjs');
  await Promise.all([workspace, profileHome, nativeHome].map((directory) => mkdir(directory, { recursive: true })));
  await writeFile(native, shim);
  await writeFile(effectGuard, "export function decideNativeHookPayload(){ return { decision: 'allow' }; }");
  await writeFile(join(nativeHome, 'config.toml'), 'default_model = "fixture-model"\n');
  const approvals = [];
  const server = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
    approvals.push(body);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ approved: body.token === 'fixture-secret' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const approvalBridgeFile = join(root, 'approval.json');
  await writeFile(approvalBridgeFile, JSON.stringify({
    url: 'http://127.0.0.1:' + server.address().port + '/approve', token: 'fixture-secret',
  }));
  const descriptor = join(root, 'input.json');
  const input = {
    command: process.execPath, args: [native], nativeConfigurationHome: nativeHome, accountMode: 'native',
    accountRevision: 'native-revision', workspace, runHome: root, profileHome, prompt, instructions,
    model: 'fixture-model', brand: { displayName: 'Fixture' }, role: 'kimi', approvalBridgeFile, effectGuard,
    profileProjectRoot: workspace, profileOwner: { userId: 'owner', threadId: 'thread' },
    executionPreferences: { model: 'fixture-model', configurationSource: 'native_tool', nativeAuthentication: true, workspaceWriteApproval: 'ask_user' },
  };
  await writeFile(descriptor, JSON.stringify(input));
  function spawnHelper(mode) {
    const child = spawn(process.execPath, [helper, mode], {
      env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: descriptor }, stdio: ['pipe','pipe','inherit'], windowsHide: true,
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    return { child, closed: once(child, 'close'), records: readNdjson(child.stdout) };
  }
  const { child, closed, records } = spawnHelper('acp-workspace-turn');
  const { value } = await records.next();
  assert.equal(value.event, 'acp_bound');
  assert.match(value.nativeInstructions, /write_workspace_file/);
  assert.equal(value.nativeSessionId, nativeId);
  assert.deepEqual(value.declaredServerNames, ['clowder-workspace']);
  child.stdin.end(JSON.stringify({ prompt }) + '\n');
  assert.deepEqual((await Array.fromAsync(records)).map(({ frame }) => frame.kind), ['update', 'terminal']);
  assert.equal((await closed)[0], 0);
  assert.equal(await readFile(join(workspace, 'approved.txt'), 'utf8'), 'exact bytes');
  assert.deepEqual(approvals.map(({ conversationId, args }) => [conversationId, args.content]), [[nativeId, 'exact bytes']]);
  await writeFile(descriptor, JSON.stringify({ ...input, nativeSessionId: nativeId }));
  const resumed = spawnHelper('inspect');
  assert.deepEqual((await resumed.records.next()).value, {
    event: 'print_session', nativeSessionId: nativeId, workspaceCarrier: true,
  });
  assert.equal((await resumed.closed)[0], 0);
});
