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
    const efforts = model.supportsEffort === false
      ? []
      : Array.isArray(model.supportedEffortLevels)
        ? [...new Set(model.supportedEffortLevels.filter((value) => effortValues.has(value)))]
          .map((value) => ({ value, label: value }))
        : undefined;
    return [{ value, label: displayName ?? value, ...(resolvedModel && { resolvedModel }),
      ...(description && { description }), ...(efforts && { efforts }),
    }];
  }) : [];
}

function configuredEffort(value) {
  return effortValues.has(value) || value === 'auto' ? value : undefined;
}

function projectDefaults(models, settings, requestedModel, environmentDefaults) {
  const sources = Array.isArray(settings) ? settings : [];
  const firstValue = (read) => sources.map(read).find((value) => value !== undefined);
  const findChoice = (value) =>
    value ? models.find((row) => row.value === value || row.resolvedModel === value) : undefined;
  const resolveModel = (model) => {
    const id = model?.replace(/\[1m\]$/i, '');
    return id && (models.find((row) => row.value === id)?.resolvedModel ?? id);
  };
  const defaultModel = modelId(environmentDefaults?.model)
    ?? firstValue((source) => modelId(source?.env?.ANTHROPIC_MODEL))
    ?? firstValue((source) => modelId(source?.model));
  const envEffort = configuredEffort(environmentDefaults?.effort)
    ?? firstValue((source) => configuredEffort(source?.env?.CLAUDE_CODE_EFFORT_LEVEL));
  const effortFor = (model) => {
    const id = resolveModel(model);
    return envEffort ?? firstValue((source) =>
      configuredEffort(id && source?.modelSettings?.[id]?.effortLevel)
      ?? configuredEffort(source?.effortLevel));
  };
  const selection = modelId(requestedModel) ?? defaultModel;
  const defaultEffort = effortFor(defaultModel);
  const selectedEffort = effortFor(selection);
  return {
    ...(defaultModel && {
      defaultModel,
      defaultModelLabel: (findChoice(defaultModel) ?? findChoice(resolveModel(defaultModel)))?.label ?? defaultModel,
      defaultModelSource: 'tool_config',
    }),
    ...(defaultEffort && { defaultEffort, defaultEffortLabel: defaultEffort, defaultEffortSource: 'tool_config' }),
    ...(selection && { selectedModel: selection }),
    ...(selectedEffort && {
      selectedEffort,
      selectedEffortLabel: selectedEffort,
      selectedEffortSource: 'tool_config',
    }),
  };
}

/** Only the disposable original CLI supplies catalog data. */
export async function readClaudeSdkCatalog(query, { requestId, cwd, requestedModel, settings, environmentDefaults }, context) {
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
  const catalog = projectModels(models);
  return {
    status: catalog.length ? 'live' : 'unavailable',
    models: catalog,
    ...(!catalog.length && { message: 'discovery_failed' }),
    ...projectDefaults(catalog, settings, requestedModel, environmentDefaults),
  };
}
