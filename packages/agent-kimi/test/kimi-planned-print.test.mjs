import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import adapter from '../src/adapter.mjs';

test('planned Kimi Print records F299, restores its fingerprint and respects the fresh native failure ledger', { timeout: 15_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-print-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const profileHome = join(root, 'profile');
  const fixture = join(root, 'native.mjs');
  const helper = fileURLToPath(new URL('../src/native-helper.mjs', import.meta.url));
  const instructions = '# Kimi fixture identity';
  const id = 'session_95adc460-55c3-420b-b78a-ea2da9c19ede';
  const prompt = 'fixture message';
  await Promise.all([mkdir(workspace), mkdir(profileHome)]);
  await writeFile(fixture, [
    'import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync } from "node:fs";',
    'import { createHash } from "node:crypto";',
    'import { dirname, basename, join } from "node:path";',
    'const args = process.argv.slice(2);',
    'const resume = args.includes("--session");',
    'if (resume === args.includes("--agent-file")) process.exit(3);',
    'if (!resume && !readFileSync(args[args.indexOf("--agent-file") + 1], "utf8").includes("# Kimi fixture identity")) process.exit(4);',
    'if (!args[args.indexOf("-p") + 1].startsWith("fixture message")) process.exit(5);',
    'if (process.env.KIMI_MODEL_API_KEY !== "fixture-token-not-a-real-key") process.exit(6);',
    'if (process.env.KIMI_FIXTURE_SCOPE === "true") {',
    '  const agent = readFileSync(args[args.indexOf("--agent-file") + 1], "utf8");',
    '  const servers = JSON.parse(readFileSync(join(process.env.KIMI_CODE_HOME, "mcp.json"), "utf8")).mcpServers;',
    '  if (Object.keys(servers).join(",") !== "approved-only" || !agent.includes("mcp__approved-only__*") || agent.includes("\u0024{base_prompt}")) process.exit(7);',
    '  if (existsSync(join(process.env.KIMI_CODE_HOME, "credentials")) || readdirSync(join(process.env.KIMI_CODE_HOME, "skills")).length) process.exit(8);',
    '  if (!agent.includes("subagents: []") || agent.includes("fixture-token-not-a-real-key") || JSON.stringify(servers).includes("fixture-token-not-a-real-key")) process.exit(9);',
    '}',
    'const id = ' + JSON.stringify(id) + ';',
    'const cwd = process.cwd();',
    'const key = basename(cwd) + "_" + createHash("sha256").update(cwd).digest("hex").slice(0, 12);',
    'const file = join(process.env.KIMI_CODE_HOME, "sessions", "wd_" + key, id, "agents/main/wire.jsonl");',
    'mkdirSync(dirname(file), { recursive: true });',
    'console.log(JSON.stringify({role:"assistant",session_id:id,content:"fixture answer"}));',
    'appendFileSync(file, JSON.stringify(resume ? {type:"turn.ended",reason:"failed",error:{message:"upstream rate limit",details:{statusCode:429}}} : {type:"turn.ended",reason:"completed"}) + "\\n");',
  ].join('\n'));

  let index = 0;
  let resumed;
  let recorded;
  let scopedMember = false;
  const runtime = {
    async prepare() { return { carrier: 'cli', scopedMember }; },
    async recordPreparedInput(input) { recorded = input; },
    async openProcess({ planId }) {
      const mode = {
        'kimi-print-open': 'inspect', 'kimi-print-turn': 'turn',
        'kimi-print-scoped-open': 'scope-inspect', 'kimi-print-scoped-turn': 'scope-turn',
      }[planId];
      assert.ok(mode, planId);
      const runHome = join(profileHome, 'run-' + index++);
      await mkdir(runHome);
      const pipeInput = join(runHome, 'input.json');
      const messageImagePaths = mode === 'turn' && !resumed ? [join(runHome, 'picture.png')] : [];
      await writeFile(pipeInput, JSON.stringify({
        mode, accountMode: 'api_key', workspace, profileHome, runHome, command: process.execPath,
        args: [fixture], model: 'fixture-model', instructions, prompt,
        role: 'fixture-role', brand: { displayName: 'Fixture Brand' }, nativeSessionId: resumed, messageImagePaths,
        ...(scopedMember && {
          scopedMemberMcp: { name: 'approved-only', command: process.execPath, args: [], cwd: workspace },
        }),
      }), { mode: 0o600 });
      const child = spawn(process.execPath, [helper, mode], {
        cwd: workspace, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: pipeInput, KIMI_MODEL_API_KEY: 'fixture-token-not-a-real-key', KIMI_MODEL_BASE_URL: 'https://example.invalid/v1', KIMI_FIXTURE_SCOPE: String(scopedMember) },
      });
      const closed = once(child, 'close');
      t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
      return {
        stdout: child.stdout, stderr: child.stderr,
        exit: (async function* () { const [code, signal] = await closed; yield { code, signal }; })(),
        async writeFrozenInput() {
          if (scopedMember) assert.deepEqual(recorded.declaredServerNames, ['approved-only']);
          else if (resumed) assert.equal(recorded.nativeInstructions, undefined);
          else {
            assert.match(recorded.nativeInstructions, /Fixture Brand.*fixture-role/);
            assert.match(recorded.promptSuffix, /picture\.png/);
          }
          child.stdin.write(JSON.stringify({ prompt }) + '\n');
        },
        async endInput() { child.stdin.end(); },
        async terminate() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await closed;
        },
      };
    },
  };
  const worker = adapter.create().start().actions;
  const context = { nativeRuntime: runtime, signal: t.signal };
  const fresh = await worker.openSession({ sessionId: 'fresh', instructions }, context);
  assert.deepEqual(fresh, { ok: true, binding: { state: 'pending_first_input' } });
  assert.deepEqual(await Array.fromAsync(worker.startTurn({ sessionId: 'fresh', invocationId: 'turn-1', prompt }, context)), [
    { type: 'native_bound', nativeSessionId: id },
    { type: 'output', text: 'fixture answer' },
    { type: 'done', outcome: 'completed' },
  ]);
  resumed = id;
  let attemptedAcp = 0;
  runtime.acp = { async open() { attemptedAcp++; return { ok: false, code: 'resume_unavailable' }; } };
  const open = await worker.openSession({ sessionId: 'resume', instructions, resume: { nativeSessionId: id } }, context);
  assert.equal(attemptedAcp, 1);
  assert.deepEqual(open, { ok: true, binding: { state: 'bound', nativeSessionId: id } });
  assert.deepEqual(await Array.fromAsync(worker.startTurn({ sessionId: 'resume', invocationId: 'turn-2', prompt }, context)), [
    { type: 'output', text: 'fixture answer' },
    { type: 'status', detail: 'upstream rate limit（HTTP 429）' },
    { type: 'done', outcome: 'failed' },
  ]);
  scopedMember = true;
  resumed = undefined;
  delete runtime.acp;
  assert.deepEqual(await worker.openSession({ sessionId: 'scoped', instructions }, context), {
    ok: true, binding: { state: 'pending_first_input' },
  });
  assert.deepEqual(await Array.fromAsync(worker.startTurn({ sessionId: 'scoped', invocationId: 'turn-3', prompt }, context)), [
    { type: 'native_bound', nativeSessionId: id },
    { type: 'output', text: 'fixture answer' },
    { type: 'done', outcome: 'completed' },
  ]);
});
