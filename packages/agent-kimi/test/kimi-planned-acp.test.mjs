import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  "  if (method === 'session/close') send({id,result:{}});",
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
  "  if (!mcp && !text.startsWith('fixture Kimi role')) {",
  "     const key = basename(workspace) + '_' + createHash('sha256').update(workspace).digest('hex').slice(0,12);",
  "     const path = join(process.env.KIMI_CODE_HOME,'sessions','wd_'+key,nativeId,'agents','main','wire.jsonl');",
  '     await mkdir(dirname(path),{recursive:true});',
  "     await appendFile(path, JSON.stringify({type:'turn.ended',reason:'failed',error:{message:'fixture quota limit',details:{statusCode:429}}})+'\\n');",
  '  }',
  "  send({id,result:{stopReason:'end_turn'}});",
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
        command: process.execPath, args: [native], nativeConfigurationHome: nativeHome, accountMode: 'native',
        accountRevision: 'native-revision', workspace, runHome, profileHome, prompt, instructions,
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
    { type: 'done', outcome: 'completed' },
  ]);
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
