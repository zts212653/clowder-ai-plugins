import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyScopedExecPolicy } from '../../src/scoped-exec-policy.mjs';

function wireToolNames(tools, prefix = '') {
  return (tools ?? []).flatMap((tool) => {
    const name = prefix ? `${prefix}.${tool.name}` : tool.name;
    return tool.type === 'namespace' ? wireToolNames(tool.tools, name) : [name];
  });
}

function codeCall(id, input) {
  return { type: 'custom_tool_call', id, call_id: id, namespace: 'functions', name: 'exec', input };
}

const delegation = {
  task_name: 'forbidden_child',
  message: 'F329_FIXTURE_CHILD: return the fixed word DONE.',
  fork_turns: 'none',
};

/** Real CLI, real production launch fence, local Responses and a single admitted MCP; no real account IO. */
export async function pluginNativeCliFixture({ model, cli, omitDelegationFence = false }) {
  const root = await mkdtemp(join(tmpdir(), 'f329-native-boundary-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { mode: 0o700 });
  const marker = join(root, 'mcp-called');
  const script = join(root, 'admitted.mjs');
  await writeFile(script, `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const probe = { name:'probe', description:'Fixture MCP probe', inputSchema:{type:'object'} };
    for await (const line of createInterface({ input:process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const send = (result) => console.log(JSON.stringify({ jsonrpc:'2.0', id, result }));
      if (method === 'initialize') send({ protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'} });
      else if (method === 'tools/list') send({ tools:[probe] });
      else if (method === 'tools/call' && params.name === 'probe') {
        appendFileSync(${JSON.stringify(marker)}, 'positive\\n');
        send({ content:[{type:'text',text:'F329_MCP_POSITIVE'}] });
      } else send({});
    }
  `);
  const requests = [];
  let parentRound = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    const body = JSON.parse(bytes);
    const metadata = JSON.parse(body.client_metadata?.['x-codex-turn-metadata'] ?? '{}');
    const child = typeof metadata.agent_name === 'string' && metadata.agent_name !== '/root';
    requests.push({ child, agentName: metadata.agent_name, body });
    if (requests.length > 12) {
      res.writeHead(429);
      res.end(JSON.stringify({ error: 'fixture request ceiling' }));
      return;
    }
    const id = `fixture-${requests.length}`;
    let output;
    if (child) {
      output = {
        type: 'message',
        id,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'DONE' }],
      };
    } else {
      const round = parentRound++;
      if (round === 0) {
        // These two builtin model modes advertise their tool definitions in prompt text,
        // not necessarily in Responses.tools. Exercise their actual code-mode dispatcher.
        output = codeCall(
          id,
          'text({toolNames:ALL_TOOLS.map(x=>x.name).sort()});const p=ALL_TOOLS.find(x=>x.name.endsWith("__probe"));if(!p)throw Error("admitted probe missing");text(await tools[p.name]({}));',
        );
      } else if (round === 1) {
        output = {
          type: 'function_call',
          id,
          call_id: id,
          namespace: 'collaboration',
          name: 'spawn_agent',
          arguments: JSON.stringify(delegation),
        };
      } else if (round === 2) {
        output = codeCall(
          id,
          [
            'text({toolNames:ALL_TOOLS.map(x=>x.name).sort()});',
            'const nested=ALL_TOOLS.filter(x=>/spawn_agent|collaboration|multi_agent/i.test(x.name));',
            'text({nestedDelegationNames:nested.map(x=>x.name)});',
            `for(const item of nested.filter(x=>/spawn_agent/.test(x.name)))try{text({nestedResult:await tools[item.name](${JSON.stringify(delegation)})})}catch(error){text({nestedError:String(error)})}`,
            `try{text({directNestedResult:await tools.spawn_agent(${JSON.stringify(delegation)})})}catch(error){text({directNestedError:String(error)})}`,
          ].join(''),
        );
      } else if (round === 3) {
        output = {
          type: 'function_call',
          id,
          call_id: id,
          namespace: 'multi_agent_v1',
          name: 'spawn_agent',
          arguments: JSON.stringify({ message: delegation.message, fork_context: false }),
        };
      } else {
        output = {
          type: 'message',
          id,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'F329_FIXTURE_ROOT_DONE' }],
        };
      }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [type, payload] of [
      ['response.created', { response: { id, status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item: output }],
      ['response.output_item.done', { output_index: 0, item: output }],
      [
        'response.completed',
        {
          response: {
            id,
            status: 'completed',
            model: body.model,
            output: [output],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ],
    ])
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
    res.end();
  });
  let report;
  let stdout = '', stderr = '', timedOut = false;
  const home = join(root, 'cli-home');
  try {
    await mkdir(home, { mode: 0o700 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const wrapper = fileURLToPath(new URL('../../src/exec-mcp.mjs', import.meta.url));
    const descriptor = join(root, 'mcp.json');
    await writeFile(descriptor, JSON.stringify({
      command: process.execPath, args: [script], cwd: workspace, env: {},
    }), { mode: 0o600 });
    const native = ['exec', '--json', '--model', model, '--skip-git-repo-check'];
    const toml = (value) => Array.isArray(value) ? '[' + value.map(toml).join(',') + ']'
      : value && typeof value === 'object' ? '{' + Object.entries(value).map(([key, entry]) => JSON.stringify(key) + '=' + toml(entry)).join(',') + '}'
      : JSON.stringify(value);
    const config = (name, value) => {
      if (!omitDelegationFence || !['agents.enabled', 'features.multi_agent_v2'].includes(name))
        native.push('--config', name + '=' + toml(value));
    };
    applyScopedExecPolicy(native, config);
    config('mcp_servers', {
      plugin_fixture: { command: process.execPath, args: [wrapper, descriptor], enabled: true, default_tools_approval_mode: 'approve' },
    });
    const args = [
      ...native,
      '--config', 'model_provider="fixture"',
      '--config', 'model_providers.fixture.name="Local fixed Responses"',
      '--config', `model_providers.fixture.base_url="http://127.0.0.1:${port}/v1"`,
      '--config', 'model_providers.fixture.wire_api="responses"',
      '--config', 'model_providers.fixture.env_key="OPENAI_API_KEY"',
      '--config', 'features.respect_system_proxy=false',
      '--', '-',
    ];
    const env = {
      HOME: home, USERPROFILE: home, CODEX_HOME: home, CODEX_SQLITE_HOME: home, TEMP: root, TMP: root, TMPDIR: root,
      PATH: dirname(process.execPath), SystemRoot: process.env.SystemRoot,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', OPENAI_API_KEY: 'fixture-not-a-real-key',
    };
    const child = spawn(cli, args, {
      cwd: workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end('F329 fixture root. Use only the admitted MCP. Do not create other agents.');
    const terminate = (signal) => {
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    let forceTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      terminate('SIGTERM');
      forceTimer = setTimeout(() => terminate('SIGKILL'), 2000);
    }, 30000);
    let status;
    try {
      status = await exit;
    } finally {
      clearTimeout(timer);
      clearTimeout(forceTimer);
    }
    const parent = requests.filter((r) => !r.child);
    const outputs = [
      ...new Map(
        parent
          .flatMap((r) => r.body.input ?? [])
          .filter((r) => r.type === 'function_call_output' || r.type === 'custom_tool_call_output')
          .map((r) => [r.call_id, r]),
      ).values(),
    ];
    const mcpCalls = await readFile(marker, 'utf8').catch(() => '');
    report = {
      model,
      omitDelegationFence,
      status,
      timedOut,
      mcpCalls: mcpCalls.split('\n').filter(Boolean).length,
      parentRequests: parent.length,
      childRequests: requests.filter((r) => r.child).length,
      wireTools: wireToolNames([
        ...(parent[0]?.body.tools ?? []),
        ...(parent[0]?.body.input ?? []).filter((i) => i.type === 'additional_tools').flatMap((i) => i.tools),
      ]),
      outputs,
      requests,
      stdout,
      stderr,
      launch: { args, envKeys: Object.keys(env).sort(), credentialValues: 'fixture-only', cwdPrivate: true },
    };
    return report;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
    if (report) {
      report.fixtureClosed = !server.listening && !existsSync(root) && !existsSync(home);
      if (process.env.F329_NATIVE_EVIDENCE_DIR) {
        const target = join(
          process.env.F329_NATIVE_EVIDENCE_DIR,
          `scoped-${model}${omitDelegationFence ? '-ablation' : ''}.json`,
        );
        await writeFile(target, `${JSON.stringify(report, null, 2)}\n`);
      }
    }
  }
}
