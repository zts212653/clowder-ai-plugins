import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { filterCliArgs, helpSupportsBare, readCliModels, resolveHelpCapabilities } from '../capabilities.mjs';
import { fingerprintBinary, readCapabilityCache } from '../capability-cache.mjs';
import {
  buildCliChildEnv,
  hasUsableProfileLogin,
  isUsableCliBinary,
  prepareShadowHome,
  readLocalConfigSnapshot,
  readInstalledVersion,
  resolveCodeAgentCommand,
  resolveCommandFile,
  resolveConfigDir,
  resolveHostHome,
  spawnCodeAgent,
} from '../config.mjs';
import { writeDetectDiagnostic } from '../detect-diagnostics.mjs';
import { locateTranscript } from '../history.mjs';
import { createServeClient, startServeProcess } from '../serve-client.mjs';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
// The Host answers startTurn (through the first `prepared` frame) within 10s
// (agent-adapter-access.ts). The help probe only trims flags, so it must never
// consume that budget: bound it, then fall back to passing the arguments
// through unchanged and start the real conversation.
const TURN_HELP_PROBE_TIMEOUT_MS = 4_500;
// The Host allows 30s for catalog. A persistently slow (12s+) machine can still
// finish one `--help` here and write the positive fingerprint record that makes
// every later serve-detect, catalog and turn instant.
const CATALOG_HELP_PROBE_TIMEOUT_MS = 20_000;
const CATALOG_BUDGET_MS = 28_000;
const DELIVERABLE_LINK_NOTE =
  '当用户明确要求创建可交付的作品（如 HTML 文件），且工具已确认成功写入该文件时，在最终回复中用工作区相对路径给出 Markdown 链接，例如 [demo.html](demo.html)；普通源码修改、只读任务、写入失败、无法确认已落盘或用户明确禁止时，不要给出此类链接，也不要暴露绝对目录。';

function send(frame) {
  const text = JSON.stringify(frame) + '\n';
  return process.stdout.write(text) ? undefined : once(process.stdout, 'drain');
}

const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * CLI detection is file-only and therefore instant (< 5ms after helper boot):
 * existence, real file with content, IDE-shell exclusion, version from install
 * metadata, and login state from local files. It deliberately never spawns
 * `--version`, `--help` or `auth status`: on an enterprise slow machine a
 * single `cmd.exe -> codeagent.bat -> node` hop takes 12-18s, which the legacy
 * 4s probe reported as "unavailable". A real login expiry is graded from the
 * turn's own output by cli/adapter.mjs (codeagent_not_logged_in).
 */
async function runDetect(input) {
  const startedAt = performance.now();
  const carrier = 'cli';
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved) {
    writeDetectDiagnostic(carrier, {
      status: 'not-installed',
      reason: 'codeagent_binary_not_found',
      probeMs: performance.now() - startedAt,
    });
    await send({ status: 'not-installed', reason: 'codeagent_binary_not_found' });
    return;
  }
  const directExe = basename(resolved).toLowerCase() === 'codeagentcli.exe';
  if (!isUsableCliBinary(resolved)) {
    writeDetectDiagnostic(carrier, {
      status: 'unavailable',
      resolvedPath: resolved,
      directExe,
      reason: 'codeagent_binary_unusable',
      probeMs: performance.now() - startedAt,
    });
    await send({ status: 'unavailable', reason: 'codeagent_binary_unusable' });
    return;
  }
  // The cache only enriches the report (version fallback, cacheHit); detection
  // itself never probes and therefore never blocks on a slow CLI start.
  const cached = readCapabilityCache(fingerprintBinary(resolved, args));
  const metadata = readInstalledVersion(resolved, args);
  const version = metadata.version || cached?.version || '';
  const local = readLocalConfigSnapshot(configDir, hostHome, input.workspace);
  const loginReady = hasUsableProfileLogin(configDir) || local.hasCredentials;
  writeDetectDiagnostic(carrier, {
    status: loginReady ? 'ready' : 'login-required',
    resolvedPath: resolved,
    directExe,
    cacheHit: Boolean(cached),
    versionSource: metadata.version ? metadata.source : cached?.version ? 'cache' : '',
    loginSource: loginReady ? 'local' : 'none',
    probeMs: performance.now() - startedAt,
    timedOut: false,
  });
  await send({
    status: loginReady ? 'ready' : 'login-required',
    ...(version ? { version } : {}),
    supportsNativeTool: true,
    capabilities: { carriers: ['cli'] },
    ...(local.configuredModel ? { configuredModel: local.configuredModel } : {}),
    ...(local.configuredEffort ? { configuredEffort: local.configuredEffort } : {}),
    ...(local.customGateway ? { configurationMode: 'custom' } : {}),
  });
}

/** Prefer serve, then the CLI model list, then cached configuration. */
async function runCatalog(input) {
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  const local = readLocalConfigSnapshot(configDir, hostHome, input.workspace);

  let models = [];
  let source = 'unavailable';
  if (resolved && input.runHome) {
    // Capability flags come from the shared fingerprint cache: a warm install
    // costs zero processes, and a cold one pays a single wide-budget `--help`.
    const probeStartedAt = performance.now();
    const caps = await resolveHelpCapabilities(resolved, args, {
      cwd: input.workspace,
      env: buildCliChildEnv(input),
      timeoutMs: CATALOG_HELP_PROBE_TIMEOUT_MS,
    });
    // Leave the serve handshake enough of the Host catalog deadline to settle.
    const readyTimeoutMs = Math.max(2_000, Math.min(20_000, CATALOG_BUDGET_MS - (performance.now() - probeStartedAt)));
    const shadowHome = prepareShadowHome({ hostHome, configDir, runHome: input.runHome, mcpServers: {} });
    const env = buildCliChildEnv(input, { home: shadowHome });
    if (caps.supportsServe) {
      let server;
      try {
        server = await startServeProcess({
          command: resolved,
          baseArgs: args,
          configDir,
          cwd: input.workspace || input.runHome,
          env,
          readyTimeoutMs,
        });
        const client = createServeClient({
          port: server.port,
          token: server.token,
          cwd: input.workspace || input.runHome,
        });
        const providers = await client.getProviders();
        if (providers.ok && providers.models.length > 0) {
          models = providers.models.map((model) => ({
            value: model.provider ? `${model.provider}/${model.id}` : model.id,
            label: model.providerLabel ? `${model.label} (${model.providerLabel})` : model.label,
          }));
          source = 'live';
        }
      } catch {
        // The CLI can still supply a catalog when the server is unavailable.
      } finally {
        await server?.stop().catch(() => {});
      }
    }
    if (!models.length && !caps.timedOut) {
      models = await readCliModels(resolved, args, { cwd: input.workspace || input.runHome, env });
      if (models.length) source = 'live';
    }
  }

  if (!models.length && local.cachedModels.length) {
    models = local.cachedModels;
    source = 'configured';
  }
  if (
    local.configuredModel &&
    !models.some((model) => model.value === local.configuredModel || model.value.endsWith(`/${local.configuredModel}`))
  ) {
    models.unshift({ value: local.configuredModel, label: local.configuredModel });
    if (source === 'unavailable') source = 'configured';
  }

  await send({
    status: source,
    models,
    ...(local.configuredModel
      ? {
          defaultModel: local.configuredModel,
          defaultModelLabel: local.configuredModel,
          defaultModelSource: 'tool_config',
        }
      : {}),
  });
}

async function runCheck(input) {
  const configDir = resolveConfigDir(input);
  const { command } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved) {
    await send({ event: 'failure', code: 'codeagent_unavailable', reason: 'CodeAgent executable not found' });
    return;
  }
  const expected = input.nativeSessionId;
  if (!expected) {
    await send({ event: 'ready' });
    return;
  }
  const nativeSessionId = String(expected);
  if (!SESSION_ID_RE.test(nativeSessionId)) {
    await send({ event: 'failure', code: 'resume_unavailable', reason: 'Invalid CodeAgent session ID' });
    return;
  }
  const transcript = await locateTranscript(configDir, input.workspace, nativeSessionId);
  if (!transcript) {
    await send({
      event: 'failure',
      code: 'resume_unavailable',
      reason: 'CodeAgent local session transcript is unavailable',
    });
    return;
  }
  await send({ event: 'binding', nativeSessionId });
}

async function readFrozenPrompt(expected) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (typeof frame.prompt !== 'string') continue;
      if (frame.prompt !== expected) throw new Error('CodeAgent turn prompt is unavailable');
      return frame.prompt;
    }
  } finally {
    lines.close();
    process.stdin.once('error', () => {});
    process.stdin.destroy();
  }
  throw new Error('CodeAgent turn prompt is unavailable');
}

async function runTurn(input) {
  // An absent preference delegates selection to the native client.
  if (cleanText(input.model).toLowerCase() === 'unknown') {
    await send({
      event: 'failure',
      code: 'codeagent_model_unresolved',
      message: '该成员的模型未解析，请在成员设置中重新选择模型。',
    });
    return;
  }
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved) {
    await send({ event: 'failure', code: 'codeagent_unavailable', message: 'CodeAgent executable not found' });
    return;
  }

  // The turn only needs the help surface for argument trimming, read from the
  // shared fingerprint cache (zero processes when warm). A cold cache pays one
  // bounded `--help`; if that fails, the turn still runs with unfiltered
  // arguments instead of being blocked, and the CLI's own output decides login.
  const caps = await resolveHelpCapabilities(resolved, args, {
    cwd: input.workspace,
    env: buildCliChildEnv(input),
    timeoutMs: TURN_HELP_PROBE_TIMEOUT_MS,
  });

  const readOnly = input.readOnly === true;
  const nativeSessionId = input.nativeSessionId ? String(input.nativeSessionId) : undefined;
  const sessionId = nativeSessionId ?? randomUUID();
  const mcpServers =
    !readOnly && input.mcpConfiguration?.mcpServers && typeof input.mcpConfiguration.mcpServers === 'object'
      ? input.mcpConfiguration.mcpServers
      : {};
  const declaredServerNames = Object.keys(mcpServers).sort();

  const cliArgs = [
    '--print',
    '--verbose',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--disable-update',
    '--skip-safe-check',
    '--permission-mode',
    readOnly ? 'plan' : 'bypassPermissions',
  ];
  if (cleanText(input.model)) cliArgs.push('--model', cleanText(input.model));
  const effort = input.reasoningEffortOverride ?? input.executionPreferences?.effort;
  if (typeof effort === 'string' && effort.trim()) cliArgs.push('--effort', effort.trim());
  cliArgs.push(nativeSessionId ? '--resume' : '--session-id', sessionId);

  if (readOnly) {
    cliArgs.push('--tools', '', '--strict-mcp-config');
  } else if (declaredServerNames.length) {
    const mcpPath = join(input.runHome, 'mcp.json');
    await writeFile(mcpPath, JSON.stringify({ mcpServers }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    cliArgs.push('--mcp-config', mcpPath, '--strict-mcp-config');
  }

  const instructions = nativeSessionId ? '' : cleanText(input.instructions);
  const appendInstructions = cleanText(input.systemPrompt);
  // Writable print turns that already append system instructions also carry the small,
  // conditional deliverable-link convention. Read-only and instruction-free turns keep
  // their existing append behavior, and the Host-visible appendInstructions stay unchanged.
  const deliveryNote = !readOnly && (instructions || appendInstructions) ? DELIVERABLE_LINK_NOTE : '';
  const combined = [instructions, appendInstructions, deliveryNote].filter(Boolean).join('\n\n');
  if (combined) {
    const appendPath = join(input.runHome, 'append.txt');
    await writeFile(appendPath, combined, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    cliArgs.push('--append-system-prompt-file', appendPath);
  }

  const images = Array.isArray(input.messageImagePaths) ? input.messageImagePaths : [];
  const promptSuffix = images.length
    ? '\n\n' + images.map((path) => '[Local image path: ' + path + ']').join('\n')
    : '';
  for (const directory of new Set(images.map((path) => dirname(path)))) cliArgs.push('--add-dir', directory);

  // Bare print mode is opt-in only when the CLI's own help declares it and every capability
  // this turn must preserve (model, MCP, explicit tools, resume, read-only plan) is listed.
  const bareRequirements = ['--print', '--permission-mode'];
  if (cleanText(input.model)) bareRequirements.push('--model');
  if (typeof effort === 'string' && effort.trim()) bareRequirements.push('--effort');
  bareRequirements.push(nativeSessionId ? '--resume' : '--session-id');
  if (readOnly) {
    bareRequirements.push('--tools', '--strict-mcp-config');
  } else if (declaredServerNames.length) {
    bareRequirements.push('--mcp-config', '--strict-mcp-config');
  }
  if (combined) bareRequirements.push('--append-system-prompt-file');
  if (images.length) bareRequirements.push('--add-dir');
  if (caps.helpOk && helpSupportsBare(caps.help, { requiredFlags: bareRequirements })) {
    cliArgs.push('--bare');
  }

  const filtered = filterCliArgs(cliArgs, caps.help);
  await send({
    event: 'prepared',
    ...(instructions ? { nativeInstructions: instructions } : {}),
    ...(appendInstructions ? { appendInstructions } : {}),
    ...(promptSuffix ? { promptSuffix } : {}),
    declaredServerNames,
  });

  const prompt = await readFrozenPrompt(input.prompt);
  const child = spawnCodeAgent(resolved, [...args, ...filtered.args], {
    cwd: input.workspace,
    env: buildCliChildEnv(input),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  child.stdin.end(prompt + promptSuffix);
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        // Older 1.2605 builds may ignore stream-json and print human-readable text.
        await send({ event: 'plain_text', text: line });
        continue;
      }
      if (value === null || typeof value !== 'object') {
        await send({ event: 'plain_text', text: line });
        continue;
      }
      await send({ event: 'record', value });
    }
    const { code, signal } = await closed;
    await send({ event: 'exit', code: code ?? null, signal: signal ?? null });
    process.exitCode = code ?? 1;
  } finally {
    lines.close();
  }
}

const mode = process.argv[2];
const launch = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
if (mode === 'detect') {
  await runDetect(launch).catch((error) =>
    send({ status: 'unavailable', reason: error?.message ?? 'codeagent_detect_failed' }),
  );
} else if (mode === 'catalog') {
  await runCatalog(launch).catch(() =>
    send({ status: 'unavailable', models: [], message: 'codeagent_catalog_failed' }),
  );
} else if (mode === 'check') {
  await runCheck(launch).catch((error) =>
    send({ event: 'failure', code: 'resume_unavailable', reason: error?.message ?? 'codeagent_check_failed' }),
  );
} else if (mode === 'turn') {
  await runTurn(launch).catch(async () => {
    // Keep the exception (which may contain local paths) off the protocol; the Host settles
    // this as a typed failed turn instead of reading it as assistant prose.
    await send({ event: 'failure', code: 'codeagent_cli_failed', message: 'CodeAgent CLI 运行失败。' });
    process.exitCode = 1;
  });
} else {
  process.stderr.write(`Unknown CodeAgent CLI helper mode: ${mode}\n`);
  process.exitCode = 1;
}
