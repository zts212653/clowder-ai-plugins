import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAcpStdioRpc } from '../../acp-runtime-utils/src/stdio-rpc.mjs';

const failure = (reasonCode) => ({ outcome: 'failed', reasonCode });

async function physical(path, directory = false) {
  if (!path || !isAbsolute(path) || relative(path, await realpath(path))) throw new Error('DSH diagnostic path is linked');
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error('DSH diagnostic path is invalid');
}

function routeFromModel(model) {
  if (typeof model !== 'string' || !model.trim().startsWith('[')) return;
  let selection;
  try { selection = JSON.parse(model); } catch { return; }
  if (Array.isArray(selection) && selection.length === 2 &&
      selection.every((value) => typeof value === 'string' && value.trim() && value !== 'unknown')) {
    return { provider: selection[0], model: selection[1] };
  }
}

function configValues(options) {
  return (options ?? []).flatMap((item) => typeof item.value === 'string' ? [item] : configValues(item.options));
}

function matchesModel({ name, value }, requested) {
  if (name === requested) return true;
  if (value.startsWith('[')) {
    let pair;
    try { pair = JSON.parse(value); } catch { return false; }
    return Array.isArray(pair) && pair.length === 2 && pair[1] === requested;
  }
  const slash = value.indexOf('/');
  return slash > 0 && value.slice(slash + 1) === requested;
}

export async function runDshDiagnostic(input, verifyStandalone) {
  const { startup, runHome, secretHook } = input;
  const { args, env, credentialNames, recipe } = startup;
  const { command, cwd, preferences, servers, check } = recipe;
  await Promise.all([physical(cwd, true), physical(command), physical(secretHook)]);
  const desktop = basename(command).toLowerCase() === 'deepseek harness.exe';
  if (desktop) {
    const expected = join(dirname(command), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    if (args[0] !== '--expose-internals' || !args[1] || relative(args[1], expected) ||
        args[2] !== '--profile' || args[3] !== 'acp' || args[4] !== '--patch' || args.length !== 6)
      return failure('dsh_setup_start_failed');
    const { desktopVersion } = JSON.parse(await readFile(join(dirname(command), 'resources/runtime/primary-runtime/runtime.json'), 'utf8'));
    const version = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?$/i.exec(desktopVersion);
    const release = version && (Number(version[1]) * 1_000_000 + Number(version[2]) * 1_000 + Number(version[3]));
    if (!version || release < 2002 || (release === 2002 && version[4] && !/^rc\.(?:[5-9]|\d{2,})$/.test(version[4])))
      return failure('dsh_setup_start_failed');
    await physical(env.DSH_HOME, true);
  } else {
    await verifyStandalone({ command, args }, true);
    if (env.DSH_HOME) await physical(env.DSH_HOME, true).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  const patchIndex = args.indexOf('--patch');
  if (patchIndex >= 0) await physical(args[patchIndex + 1]);
  const overlay = join(runHome, 'connection-secret.patch.json');
  const guard = join(runHome, 'connection-check-guard.mjs');
  await writeFile(guard, [
    "export const inject = ['tools'];",
    "export function apply(ctx) {",
    "  ctx.tools.guard(() => 'clowder_connection_check_tools_disabled');",
    "  ctx.provide('clowderConnectionCheckReady', true);",
    "}",
  ].join('\n'), { flag: 'wx', mode: 0o600 });
  const route = routeFromModel(preferences.model);
  await writeFile(overlay, JSON.stringify([
    { insert: [{ id: 'cat-cafe-secret-content', name: pathToFileURL(secretHook).href }] },
    { insert: [{ id: 'clowder-connection-check-guard', name: pathToFileURL(guard).href }] },
    { id: 'acp', inject: ['acpAppStartup', 'catCafeSecretContent', 'clowderConnectionCheckReady'], ...(route && { config: route }) },
  ]), { flag: 'wx', mode: 0o600 });

  const environment = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([name]) =>
    !/^(?:AGENT_ADAPTER_|CAT_CAFE_|CLOWDER_|NODE_OPTIONS$|NODE_PATH$)/i.test(name)));
  const slots = Object.fromEntries(Object.entries(credentialNames).map(([name, slot]) => [name, process.env[slot]]));
  const child = spawn(command, [...args, '--patch', overlay], {
    cwd, env: { ...environment, ...slots }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = once(child, 'close');
  void closed.catch(() => {});
  const signal = AbortSignal.timeout(55_000);
  let stage = 'initialize';
  let sessionId;
  let text = '';
  const rpc = createAcpStdioRpc({
    stdout: child.stdout,
    stderr: child.stderr,
    write: (chunk) => new Promise((resolve, reject) => child.stdin.write(chunk, (error) => error ? reject(error) : resolve())),
  }, {
    closedMessage: 'DSH diagnostic connection closed',
    requestError: ({ code, message, data }) => Object.assign(new Error(message), { code, data }),
    onPermission: (_, _params, respond) => respond({ outcome: 'cancelled' }),
    onNotification(method, params) {
      const update = params?.update;
      if (stage === 'prompt' && method === 'session/update' && params.sessionId === sessionId &&
          update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
          typeof update.content.text === 'string' && text.length < 8192) text += update.content.text.slice(0, 8192 - text.length);
    },
  });
  try {
    await rpc.request('initialize', { protocolVersion: 1 }, signal);
    stage = 'session';
    let session = await rpc.request('session/new', { cwd, mcpServers: servers }, signal);
    sessionId = session.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return failure('dsh_setup_test_failed');
    stage = 'configuration';
    for (const [category, id, requested] of [
      ['model', 'model', preferences.model],
      ['thought_level', 'reasoning_effort', preferences.effort],
    ]) {
      if (requested === undefined) continue;
      const option = session.configOptions?.find((item) => item.category === category || item.id === id);
      const available = configValues(option?.options);
      const exact = available.filter((item) => item.value === requested);
      const choices = category !== 'model' || exact.length ? exact : available.filter((item) => matchesModel(item, requested));
      if (!option || choices.length !== 1) return failure('session_configuration_unavailable');
      const { value } = choices[0];
      if (option.currentValue === value) continue;
      session = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value }, signal);
      if (!session?.configOptions?.some((item) => item.id === option.id && item.currentValue === value))
        return failure('session_configuration_unavailable');
    }
    stage = 'prompt';
    const result = await rpc.request('session/prompt', { sessionId, prompt: [{
      type: 'text',
      text: check === 'member'
        ? 'Connection check. Reply DSH_CONNECTION_OK as text without calling tools.'
        : 'Connection test. Reply only DSH_CONNECTION_OK. Do not use tools or access files.',
    }] }, signal);
    if (result.stopReason === 'end_turn' && (check === 'member' ? text.trim() : text.includes('DSH_CONNECTION_OK')))
      return { outcome: 'passed', sessionId };
    return check === 'member'
      ? { outcome: 'partial', reasonCode: 'model_reply_unconfirmed' }
      : failure('dsh_setup_test_failed');
  } catch (error) {
    if (signal.aborted) return { outcome: 'unknown', reasonCode: 'check_timed_out' };
    const detail = (error.message ?? '') + '\n' + (JSON.stringify(error.data) ?? '');
    if (/Invalid schema for function|is not a \\?"regex\\?"/i.test(detail)) return failure('tool_schema_rejected');
    if (/dsh_desktop_auth_read_only|Credential store modify failed/.test(detail))
      return failure('dsh_setup_auth_refresh_required');
    if (/no credential for provider route[\s\S]+which is not set|no API key for provider route[\s\S]+through the credentials service/i.test(detail))
      return failure('dsh_setup_credential_missing');
    return failure(stage === 'initialize' ? 'dsh_setup_start_failed' :
      stage === 'configuration' && check === 'member' ? 'session_configuration_unavailable' : 'dsh_setup_test_failed');
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
  }
}
