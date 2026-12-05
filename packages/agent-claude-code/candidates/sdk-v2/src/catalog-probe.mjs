import { addAbortListener } from 'node:events';
import { isAbsolute, posix, win32 } from 'node:path';
import { createSdkProcess } from './host-process.mjs';

const effortValues = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const nonEmpty = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit ? value : undefined;
function modelId(value) {
  const id = nonEmpty(value, 512);
  return id && !posix.isAbsolute(id) && !win32.isAbsolute(id) ? id : undefined;
}

function projectModels(raw) {
  return Array.isArray(raw) ? raw.slice(0, 256).flatMap((model) => {
    const value = modelId(model?.value);
    if (!value) return [];
    const resolvedModel = modelId(model.resolvedModel);
    const displayName = nonEmpty(model.displayName, 256);
    const description = nonEmpty(model.description, 1024);
    return [{ value, ...(resolvedModel && { resolvedModel }), ...(displayName && { displayName }),
      ...(description && { description }), ...(typeof model.supportsEffort === 'boolean' && { supportsEffort: model.supportsEffort }),
      ...(Array.isArray(model.supportedEffortLevels) && {
        supportedEffortLevels: [...new Set(model.supportedEffortLevels.filter((value) => effortValues.has(value)))],
      }),
    }];
  }) : [];
}

function projectDefaults(model, effort) {
  return {
    ...(modelId(model) && { ANTHROPIC_MODEL: model }),
    ...(effortValues.has(effort) && { CLAUDE_CODE_EFFORT_LEVEL: effort }),
  };
}

/** Only the disposable original CLI supplies catalog data. */
export async function readClaudeSdkCatalog(query, { requestId, cwd, environmentDefaults }, context) {
  const native = context?.nativeRuntime;
  if (typeof native?.openProcess !== 'function' || typeof requestId !== 'string' || !requestId ||
      typeof cwd !== 'string' || !isAbsolute(cwd) || !context.signal)
    throw new Error('Claude SDK catalog probe unavailable');
  if (context.signal.aborted) throw new Error('Claude SDK catalog request ended');

  const controller = new AbortController();
  const cancellation = addAbortListener(context.signal, () => controller.abort());
  const timeout = setTimeout(() => controller.abort(), 20_000);
  const aborted = new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
  const read = (task) => Promise.race([Promise.resolve().then(task).catch(() => undefined), aborted]);
  async function* noPrompts() { await aborted; }

  let child;
  let opened = false;
  let session;
  let models;
  try {
    models = await read(() => {
      session = query({ prompt: noPrompts(), options: {
        cwd,
        abortController: controller,
        pathToClaudeCodeExecutable: 'claude',
        env: {},
        settingSources: [],
        persistSession: false,
        permissionMode: 'plan',
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        spawnClaudeCodeProcess({ args, signal }) {
          if (child) throw new Error('Claude SDK catalog requested more than one process');
          const launch = AbortSignal.any([controller.signal, signal]);
          child = createSdkProcess(async () => {
            launch.throwIfAborted();
            const lease = await native.openProcess({ hostSessionId: requestId, args }, launch);
            opened = true;
            return lease;
          });
          return child.process;
        },
      } });
      return session.supportedModels();
    });
  } finally {
    clearTimeout(timeout);
    cancellation[Symbol.dispose]();
    controller.abort();
    session?.close();
    child?.process.kill();
    const exit = await child?.exited.catch(() => undefined);
    if (opened && !exit) throw new Error('Claude SDK catalog process exit unconfirmed');
  }
  if (context.signal.aborted) throw new Error('Claude SDK catalog request ended');
  const env = projectDefaults(environmentDefaults?.model, environmentDefaults?.effort);
  return { models: projectModels(models), ...(Object.keys(env).length && { env }) };
}
