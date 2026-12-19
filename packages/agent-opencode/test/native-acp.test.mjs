import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import adapter from '../src/adapter.mjs';

test(
  'OpenCode ACP uses exact saved IDs, records frozen input, cancels, forks and observes compaction',
  { timeout: 20_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-acp-fixture-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const helper = fileURLToPath(new URL('../src/native-helper.mjs', import.meta.url));
    const mock = join(root, 'wire.mjs');
    const image = join(root, 'image.png');
    await writeFile(mock, MOCK);
    await writeFile(image, 'staged image');
    const declarations = [];
    const returned = [];
    const records = [];
    const actions = adapter.create().start().actions;
    const instructions = 'L0 identity';
    const systemPrompt = 'Turn policy';
    const context = {
      signal: t.signal,
      nativeRuntime: {
        async openProcess({ planId, hostSessionId }) {
          const mode = planId.slice(4);
          const runHome = join(root, String(returned.length));
          returned.push(false);
          const index = returned.length - 1;
          await mkdir(runHome);
          const input = join(runHome, 'input.json');
          const nativeSessionId =
            hostSessionId === 'new' ? undefined : hostSessionId === 'wrong' ? 'ses_wrong' : 'ses_saved';
          await writeFile(
            input,
            JSON.stringify({
              workspace: root,
              profileHome: root,
              runHome,
              hostHome: root,
              command: process.execPath,
              args: [mock],
              nativeSessionId,
              instructions,
              systemPrompt,
              prompt: hostSessionId === 'cancel' ? 'wait' : 'frozen request',
              acpMcpServers: [{ name: 'declared' }],
              messageImagePaths: [image],
              model: 'openai/gpt-test',
              accountModels: { authType: 'api_key', aliases: { 'gpt-test': 'upstream' } },
            }),
          );
          const child = spawn(process.execPath, [helper, mode], {
            env: { ...process.env, AGENT_ADAPTER_INPUT_FILE: input, CLOWDER_OPENCODE_API_KEY: 'fixture-key' },
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });
          const exited = once(child, 'close');
          return {
            stdout: child.stdout,
            stderr: child.stderr,
            exit: (async function* () {
              const [code, signal] = await exited;
              yield { code, signal };
            })(),
            async writeFrozenInput() {
              assert.equal(declarations.length, mode === 'turn' ? records.length + 1 : 0);
              records.push(JSON.parse(await readFile(join(runHome, 'opencode.json'), 'utf8')));
              child.stdin.write(
                JSON.stringify({ prompt: hostSessionId === 'cancel' ? 'wait' : 'frozen request' }) + '\n',
              );
            },
            async endInput() {
              child.stdin.end();
            },
            async terminate() {
              if (child.exitCode === null && child.signalCode === null) child.kill();
              await exited;
              returned[index] = true;
            },
          };
        },
        async recordPreparedInput(input) {
          declarations.push(input);
        },
        async publishCompaction(event) {
          observed.push(event);
        },
      },
    };
    const opened = await actions.openSession({ sessionId: 'new', instructions }, context);
    assert.deepEqual(opened, { ok: true, binding: { state: 'pending_first_input' } });
    const events = await Array.fromAsync(
      actions.startTurn(
        {
          sessionId: 'new',
          invocationId: 'first',
          prompt: 'frozen request',
        },
        context,
      ),
    );
    assert.deepEqual(events, [
      { type: 'native_bound', nativeSessionId: 'ses_saved' },
      { type: 'status', detail: 'ACP session model: opencode/free-model' },
      { type: 'output', text: 'L0 identity\n\nTurn policy\n\nfrozen request' },
      { type: 'done', outcome: 'completed' },
    ]);
    assert.deepEqual(declarations[0], {
      nativeInstructions: instructions,
      appendInstructions: systemPrompt,
      declaredServerNames: ['declared'],
    });
    const config = records[0];
    assert.equal(config.model, 'openai-compat/gpt-test');
    assert.equal(config.provider['openai-compat'].models['gpt-test'].id, 'upstream');
    assert.equal(config.provider['openai-compat'].options.apiKey, '{env:CLOWDER_OPENCODE_API_KEY}');
    assert.doesNotMatch(JSON.stringify(config), /fixture-key/);

    const resume = { nativeSessionId: 'ses_saved' };
    assert.deepEqual(await actions.openSession({ sessionId: 'resume', instructions, resume }, context), {
      ok: true,
      binding: { state: 'bound', nativeSessionId: 'ses_saved' },
    });
    assert.equal(
      (
        await actions.openSession(
          { sessionId: 'wrong', instructions, resume: { nativeSessionId: 'ses_wrong' } },
          context,
        )
      ).code,
      'resume_unavailable',
    );
    const continued = await Array.fromAsync(
      actions.startTurn(
        {
          sessionId: 'resume',
          invocationId: 'second',
          prompt: 'frozen request',
        },
        context,
      ),
    );
    assert.deepEqual(continued[0], { type: 'status', detail: 'ACP session model: openai-compat/gpt-test' });
    assert.equal(continued[1].text, 'Turn policy\n\nfrozen request');
    assert.equal(declarations[1].nativeInstructions, '');

    await actions.openSession({ sessionId: 'cancel', instructions, resume }, context);
    const stream = actions.startTurn({ sessionId: 'cancel', invocationId: 'third', prompt: 'wait' }, context);
    assert.deepEqual((await stream.next()).value, { type: 'status', detail: 'ACP session model: openai-compat/gpt-test' });
    assert.deepEqual((await stream.next()).value, { type: 'output', text: 'waiting' });
    assert.deepEqual(actions.cancel({ sessionId: 'cancel', invocationId: 'third' }), { ok: true });
    assert.deepEqual((await stream.next()).value, { type: 'done', outcome: 'cancelled' });
    await stream.return();

    const observed = [];
    assert.deepEqual(await actions.fork({ sessionId: 'ses_saved' }, context), {
      sourceRuntimeSessionId: 'ses_saved',
      forkedRuntimeSessionId: 'ses_fork',
    });
    const compacted = await actions.compact({ sessionId: 'ses_saved' }, context);
    assert.deepEqual(observed, [compacted]);
    assert.equal(compacted.eventId, 'opencode_acp:ses_saved:message_01');
    assert.ok(returned.every(Boolean));
  },
);

const MOCK = [
  'import { createInterface } from "node:readline";',
  'const sessionId = "ses_saved";',
  'const send = (frame) => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));',
  'const update = (update, sid = sessionId) => send({method:"session/update",params:{sessionId:sid,update}});',
  'for await (const line of createInterface(process.stdin)) {',
  '  const {id,method,params} = JSON.parse(line); let result;',
  '  if (method === "initialize") result = {agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{fork:{}}}};',
  '  if (method === "session/new" || method === "session/load") {',
  '    update({sessionUpdate:"available_commands_update",availableCommands:[{name:"compact"}]});',
  '    const model = {id:"routing",category:"model",currentValue:"opencode/previous"};',
  '    result = method === "session/new" ? {sessionId,models:{currentModelId:"opencode/free-model"}} : {sessionId,configOptions:[model]};',
  '  }',
  '  if (method === "session/set_config_option") result = {configOptions:[{id:"routing",category:"model",currentValue:params.value}]};',
  '  if (method === "session/fork") result = {sessionId:"ses_fork"};',
  '  if (method === "session/prompt") {',
  '    const [{text}, image] = params.prompt;',
  '    if (text === "/compact") {',
  '      update({sessionUpdate:"session_info_update",_meta:{"opencode/compaction":{reason:"manual",messageId:"stale_marker",status:"completed"}}});',
  '      update({sessionUpdate:"session_info_update",_meta:{"opencode/child-session":true,"opencode/compaction":{reason:"manual",messageId:"child",status:"started"}}});',
  '      for (const status of ["started","completed"]) update({sessionUpdate:"session_info_update",_meta:{"opencode/compaction":{reason:"manual",messageId:"message_01",status}}});',
  '    } else {',
  '      if (image.type !== "image" || image.data !== Buffer.from("staged image").toString("base64")) process.exit(8);',
  '      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:text.endsWith("wait") ? "waiting" : text}});',
  '      if (text.endsWith("wait")) continue;',
  '    }',
  '    result = {stopReason:"end_turn"};',
  '  }',
  '  if (id !== undefined) send({id,result});',
  '}',
].join('\n');
