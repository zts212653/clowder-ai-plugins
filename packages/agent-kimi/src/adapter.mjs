import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readNativeProfileText } from '../../acp-runtime-utils/src/native-profile-text.mjs';
import declaration from '../agent-adapter-v2.json' with { type: 'json' };
import { streamKimiAcpTurn } from './kimi-acp-turn.mjs';
import { normalizeKimiEvent } from './kimi-events.mjs';
import { forkKimiAcp, inspectKimiProcess, runKimiAcp, runKimiPrint } from './kimi-planned-process.mjs';
import { parseKimiCliUsageOutput } from './kimi-quota.mjs';

const capabilities = { carriers: declaration.adapters[0].carriers };
const carrierMetadata = {
  defaultCarrier: 'acp',
  supportedCarriers: ['acp', 'cli'],
  supportsNativeTool: { acp: true, cli: true },
};
const portMissing = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };

const tomlString = (value) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function tomlQuoted(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(
    '^[ \\t]*' + escaped + '[ \\t]*=[ \\t]*(?:"([^"\\\\\\r\\n]+)"|\'([^\'\\r\\n]+)\')[ \\t]*(?:#.*)?$',
    'mu',
  ).exec(text);
  return tomlString(match?.[1] ?? match?.[2]);
}

function tomlBoolean(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp('^[ \\t]*' + escaped + '[ \\t]*=[ \\t]*(true|false)[ \\t]*(?:#.*)?$', 'mu').exec(text);
  return match ? match[1] === 'true' : undefined;
}

// A provider block is one exact [providers.<name>] table, not an OAuth subtable.
function providerSection(section) {
  const header = /^[ \t]*\[providers\.([\w-]+)\][ \t]*(?:#.*)?\r?$/u.exec(section.split('\n', 1)[0]);
  return header ? header[1] : undefined;
}

function providerHasLocalCredential(section) {
  return [
    'api_key',
    'apiKey',
    'key',
    'api_key_env',
    'apiKeyEnv',
    'env_key',
  ].some((key) => tomlQuoted(section, key)) || Boolean(
    tomlQuoted(section, 'base_url') || tomlQuoted(section, 'baseURL'),
  );
}

function kimiDefaults(config, models) {
  const [preamble] = config.split(/^[ \t]*\[/mu, 1);
  const thinking = config.split(/(?=^[ \t]*\[)/mu).find((section) =>
    /^[ \t]*\[thinking\][ \t]*(?:#.*)?\r?$/u.test(section.split('\n', 1)[0]));
  const defaultModel = tomlQuoted(preamble, 'default_model');
  const thinkingEnabled = [
    tomlBoolean(preamble, 'thinking.enabled'),
    tomlBoolean(preamble, 'default_thinking'),
    thinking ? tomlBoolean(thinking, 'enabled') : undefined,
  ].find((value) => typeof value === 'boolean');
  const configuredEffort = thinkingEnabled === false
    ? undefined
    : tomlQuoted(preamble, 'thinking.effort') ?? (thinking ? tomlQuoted(thinking, 'effort') : undefined);
  return {
    ...(defaultModel && { configuredModel: defaultModel }),
    ...(configuredEffort && { configuredEffort }),
    thinkingEnabled,
    ...((defaultModel === undefined || !models.includes(defaultModel)) && { requiresExplicitModel: true }),
  };
}

async function kimiProfileRequirements(signal) {
  const nativeHome = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
  const home = process.env.KIMI_CODE_HOME || join(nativeHome || homedir(), '.kimi-code');
  try {
    const config = await readNativeProfileText(join(home, 'config.toml'), signal);
    if (!config) return { requiresSetup: true };
    // Recognize the model sections written by Kimi Code without treating arbitrary TOML as a configured route.
    if (config.includes('"""') || config.includes("'''")) return { requiresSetup: true };
    const sections = config.split(/(?=^[ \t]*\[)/mu);
    const models = sections.flatMap((section) => {
      const header = /^[ \t]*\[models\.(?:"([^"\\\r\n]+)"|'([^'\r\n]+)'|([\w-]+))\][ \t]*(?:#.*)?\r?$/u
        .exec(section.split('\n', 1)[0]);
      if (!header || !/^[ \t]*provider[ \t]*=[ \t]*["'][^"'\r\n]+["']/mu.test(section) ||
        !/^[ \t]*model[ \t]*=[ \t]*["'][^"'\r\n]+["']/mu.test(section)) return [];
      const [, quoted, literal, bare] = header;
      return [quoted ?? literal ?? bare];
    });
    if (!models.length) return { requiresSetup: true };

    const localProvider = sections.some((section) =>
      providerSection(section) !== undefined && providerHasLocalCredential(section));
    // OAuth is one credential path, not a prerequisite for a locally configured provider.
    let oauth = false;
    try {
      const raw = await readNativeProfileText(join(home, 'credentials', 'kimi-code.json'), signal);
      const credential = raw && JSON.parse(raw);
      oauth = [credential?.access_token, credential?.refresh_token].some((value) =>
        typeof value === 'string' && Boolean(value.trim()));
    } catch {
      signal.throwIfAborted();
    }
    if (!localProvider && !oauth) return { requiresSetup: true };

    return { requiresSetup: false, ...kimiDefaults(config, models) };
  } catch {
    signal.throwIfAborted();
    return { requiresSetup: true };
  }
}


async function readKimiModelOptions({ model }, context) {
  const readCatalog = context?.nativeRuntime?.readCatalog;
  if (!readCatalog) throw new Error('catalog_unavailable');
  const projection = await readCatalog(context.signal);
  const { config } = projection;
  const observed = config
    ? {
        defaultModel: typeof config.default_model === 'string' ? config.default_model : undefined,
        thinkingEnabled: [config['thinking.enabled'], config.default_thinking].find((value) => typeof value === 'boolean'),
        models: projection.rows.map(({ key, fields }) => {
          const efforts = Array.isArray(fields.support_efforts) ? fields.support_efforts : undefined;
          const preferred = [config['thinking.effort'], fields['overrides.default_effort'] ?? fields.default_effort];
          return { alias: key, efforts, defaultEffort: preferred.find((value) => efforts?.includes(value)) };
        }),
      }
    : projection;
  const { defaultModel, thinkingEnabled, models: rows } = observed;
  const models = rows.map(({ alias, defaultEffort, efforts }) => ({
    value: alias,
    label: alias,
    defaultEffort: thinkingEnabled === false ? undefined : defaultEffort,
    efforts: (efforts ?? []).map((value) => ({ value, label: value })),
  }));
  const defaultEffort = models.find(({ value }) => value === defaultModel)?.defaultEffort;
  if (defaultModel && !models.some(({ value }) => value === defaultModel)) {
    models.unshift({ value: defaultModel, label: defaultModel, efforts: [] });
  }
  const selectedModel = model || defaultModel;
  const selected = models.find(({ value }) => value === selectedModel);
  return { defaultModel, defaultEffort, models, selectedModel, selected, thinkingEnabled };
}

// nativeRuntime is a Host grant for this call. No executable path, account
// environment or other role's session comes from the worker's input DTO.
function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      return {
        actions: {
          describe: () => ({ title: 'Kimi Code' }),
          async detect(_input, context) {
            const state = await context?.nativeRuntime?.inspect?.(context.signal) ?? portMissing;
            if (state.status !== 'ready') return { ...state, ...carrierMetadata, onboardingEligible: false };
            const { thinkingEnabled: _thinkingEnabled, requiresSetup, ...defaults } =
              await kimiProfileRequirements(context.signal);
            return {
              ...state,
              ...carrierMetadata,
              onboardingEligible: !requiresSetup,
              capabilities,
              ...(requiresSetup
                ? {
                    requiresSetup: true,
                    setupTarget: 'accounts',
                    setupHint: '请在 ~/.kimi-code/config.toml 配置 provider 与模型，或完成 Kimi Code CLI 登录后重试。',
                  }
                : { requiresSetup: false, ...defaults }),
            };
          },
          async options(input, context) {
            const { defaultModel, defaultEffort, models, selected } = await readKimiModelOptions(input, context);
            return {
              models: models.map(({ value, label, efforts }) => ({ value, label, efforts })),
              ...(defaultModel ? { configuredModel: defaultModel } : {}),
              ...(defaultEffort ? { configuredEffort: defaultEffort } : {}),
              ...(selected ? { effortOptions: selected.efforts } : {}),
            };
          },
          async catalog(input, context) {
            const { defaultModel, defaultEffort, models, selectedModel, selected, thinkingEnabled } =
              await readKimiModelOptions(input, context);
            return {
              status: models.length ? 'configured' : 'unavailable',
              models,
              thinkingEnabled,
              defaultModel,
              ...(defaultModel ? { defaultModelLabel: defaultModel } : {}),
              defaultEffort,
              ...(defaultEffort ? { defaultEffortLabel: defaultEffort } : {}),
              ...(defaultModel ? { defaultModelSource: 'tool_config' } : {}),
              ...(defaultEffort ? { defaultEffortSource: 'tool_config' } : {}),
              selectedModel,
              ...(selectedModel ? { selectedModelLabel: selectedModel } : {}),
              selectedEffort: selected?.defaultEffort,
              ...(selected?.defaultEffort ? { selectedEffortSource: 'tool_config' } : {}),
              effortOptions: selected?.efforts,
            };
          },
          async listLocalSessions({ limit }, context) {
            const sessions = context?.nativeRuntime?.localSessions;
            if (!sessions?.list) throw new Error('Kimi local session list unavailable');
            return sessions.list(limit, context.signal);
          },
          async inspectLocalSession({ sessionId }, context) {
            const sessions = context?.nativeRuntime?.localSessions;
            if (!sessions?.inspect) throw new Error('Kimi local session inspection unavailable');
            return sessions.inspect(sessionId, context.signal);
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!input.instructions.trim()) return { ok: false, code: 'failed', reason: 'Kimi identity is empty' };
            if (runtime?.acp) {
              const opened = await runtime.acp.open({
                hostSessionId: input.sessionId,
                resumeNativeSessionId: input.resume?.nativeSessionId,
              }, context.signal);
              if (opened.ok) {
                sessions.set(input.sessionId, {
                  nativeSessionId: opened.nativeSessionId,
                  acp: true,
                  bindingPending: input.resume?.nativeSessionId === undefined,
                });
                return { ok: true, binding: { state: 'bound', nativeSessionId: opened.nativeSessionId } };
              }
              if (opened.code !== 'resume_unavailable' || !runtime.prepare)
                return {
                  ok: false,
                  code: opened.code === 'resume_unavailable' ? 'resume_unavailable' : 'failed',
                  reason: opened.reason || 'Kimi ACP session is unavailable',
                };
            }
            if (!runtime?.prepare) return { ok: false, code: 'failed', reason: portMissing.reason };
            const resume = input.resume?.nativeSessionId;
            // Match the fingerprint format used by existing Kimi members.
            const fingerprint = createHash('sha256').update(input.instructions).digest('hex').slice(0, 16);
            const planned = Boolean(runtime.openProcess);
            const plan = await runtime.prepare({
              hostSessionId: input.sessionId,
              resumeNativeSessionId: input.resume?.nativeSessionId,
              instructions: input.instructions,
            }, context.signal);
            const carrier = !runtime.acp && plan?.carrier === 'acp' ? 'acp' : 'print';
            // A fresh, unscoped ACP conversation binds on its first turn. The
            // check helper would only parse configuration and reserve a second
            // native process/lease before the real provider has started.
            if (planned && carrier === 'acp' && !resume && !plan.scopedMember) {
              sessions.set(input.sessionId, { plannedAcp: true, readOnly: plan.readOnly });
              return { ok: true, binding: { state: 'pending_first_input' } };
            }
            const prepared = planned
              ? await inspectKimiProcess(runtime, input.sessionId, carrier, plan, context.signal)
              : plan;
            if (!prepared) return { ok: false, code: input.resume ? 'resume_unavailable' : 'failed', reason: 'Kimi session unavailable' };
            if (((carrier === 'acp' && !prepared.print) || prepared.workspaceCarrier) && prepared.nativeSessionId === resume) {
              sessions.set(input.sessionId, {
                nativeSessionId: resume, plannedAcp: true, workspace: prepared.workspaceCarrier,
                scopedMember: prepared.scopedMember, readOnly: plan?.readOnly,
              });
              return { ok: true, binding: resume ? { state: 'bound', nativeSessionId: resume } : { state: 'pending_first_input' } };
            }
            if (resume && prepared.nativeSessionId !== resume) {
              return { ok: false, code: runtime.acp ? 'failed' : 'resume_unavailable', reason: 'Kimi session identity unavailable' };
            }
            if (resume && prepared.sessionFingerprint !== fingerprint) {
              const identityStatus = prepared.sessionFingerprint === undefined ? 'unverifiable' : 'stale';
              return { ok: false, code: runtime.acp ? 'failed' : 'resume_unavailable', reason: 'Kimi session identity changed', identityStatus };
            }
            if (!resume && !planned && !prepared.agentFile)
              return { ok: false, code: 'failed', reason: 'Kimi agent file is unavailable' };
            sessions.set(input.sessionId, {
              nativeSessionId: resume,
              fingerprint,
              planned,
              ...(planned ? { credentialVersion: prepared.credentialVersion, scopedMember: prepared.scopedMember } : {}),
            });
            const binding = resume
              ? { state: 'bound', nativeSessionId: resume }
              : { state: 'pending_first_input' };
            return { ok: true, binding };
          },
          async *startTurn(input, context) {
            const runtime = context?.nativeRuntime;
            const session = sessions.get(input.sessionId);
            if (!session || turns.has(input.sessionId) ||
                (session.acp ? !runtime?.acp : session.planned || session.plannedAcp ? !runtime?.openProcess : !runtime?.run))
              throw new Error('Kimi session unavailable');
            const controller = new AbortController();
            const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
            turns.set(input.sessionId, { invocationId: input.invocationId, controller });
            let messageUsage;
            let replySeen = false;
            let toolIndex = 0;
            try {
              if (session.acp) {
                if (session.bindingPending && !signal.aborted) {
                  yield { type: 'native_bound', nativeSessionId: session.nativeSessionId };
                  if (!signal.aborted) session.bindingPending = false;
                }
                yield* streamKimiAcpTurn(runtime.acp, input, session.nativeSessionId, signal);
                return;
              }
              if (session.plannedAcp) {
                const frames = runKimiAcp(runtime, input, session, signal);
                const first = await frames.next();
                if (first.value?.kind === 'binding')
                  yield { type: 'native_bound', nativeSessionId: first.value.nativeSessionId };
                const acp = { async *prompt() {
                  if (!first.done && first.value?.kind !== 'binding') yield first.value;
                  yield* frames;
                } };
                try {
                  yield* streamKimiAcpTurn(acp, input, session.nativeSessionId, signal, { propagateAbortErrors: true });
                } finally {
                  await frames.return();
                }
                return;
              }
              const stream = session.planned
                ? runKimiPrint(runtime, input, session, signal)
                : await runtime.run({ hostSessionId: input.sessionId, args: [] }, signal);
              for await (const frame of stream) {
                if (frame.kind === 'exit') {
                  const outcome = signal.aborted ? 'cancelled' : frame.code === 0 && replySeen && !frame.failure ? 'completed' : 'failed';
                  if (frame.failure && !signal.aborted) yield { type: 'status', detail: frame.failure };
                  yield { type: 'done', outcome, ...(messageUsage ? { messageUsage } : {}) };
                  return;
                }
                if (signal.aborted) continue;
                const event = normalizeKimiEvent(frame.value);
                if (event.kind === 'ignored') continue;
                const observed = event.sessionId;
                if (observed && session.nativeSessionId && observed !== session.nativeSessionId) {
                  throw new Error('Unexpected Kimi native session');
                }
                if (observed && !session.nativeSessionId) {
                  await runtime.recordSessionFingerprint?.({
                    hostSessionId: input.sessionId,
                    nativeSessionId: observed,
                    fingerprint: session.fingerprint,
                  }, signal);
                  session.nativeSessionId = observed;
                  yield { type: 'native_bound', nativeSessionId: observed };
                }
                if (event.kind !== 'assistant') continue;
                if (event.thinking) yield { type: 'thinking', text: event.thinking.slice(0, 65536) };
                if (event.text) {
                  replySeen = true;
                  yield { type: 'output', text: event.text };
                }
                for (const tool of event.tools) {
                  toolIndex += 1;
                  yield { type: 'tool_call', callId: `tool-${toolIndex}`, name: tool.name, input: tool.input };
                }
                messageUsage = event.usage ?? messageUsage;
              }
            } finally {
              turns.delete(input.sessionId);
            }
          },
          cancel(input) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
            turn.controller.abort();
            return { ok: true };
          },
          async release(input, context) {
            turns.get(input.sessionId)?.controller.abort();
            const session = sessions.get(input.sessionId);
            sessions.delete(input.sessionId);
            if (session?.acp) await context?.nativeRuntime?.acp?.release(input.sessionId);
            return { ok: true };
          },
          async fork(input, context) {
            if (!context?.nativeRuntime?.openProcess ||
                ![...sessions.values()].some(({ nativeSessionId, forkable }) => nativeSessionId === input.sessionId && forkable))
              throw new Error('Kimi ACP fork source is unavailable');
            const forkedRuntimeSessionId = await forkKimiAcp(
              context.nativeRuntime, input.sessionId, input.sessionId, context.signal,
            );
            return { sourceRuntimeSessionId: input.sessionId, forkedRuntimeSessionId };
          },
          async quota(_input, context) {
            const terminal = context?.nativeRuntime?.terminal;
            if (!terminal) throw new Error(portMissing.reason);
            const { output, observedAt } = await terminal.capture({ submit: '/usage' }, context.signal);
            const items = parseKimiCliUsageOutput(output, observedAt);
            if (items.length === 0) throw new Error('Kimi quota observation unavailable');
            return {
              source: 'native-command',
              observedAt,
              windows: items.map((item) => ({
                id: item.poolId,
                label: item.label,
                unit: 'ratio',
                used: (item.percentKind === 'remaining' ? 100 - item.usedPercent : item.usedPercent) / 100,
                ...(item.resetsAt ? { resetsAt: item.resetsAt } : {}),
              })),
            };
          },
        },
        stop() {
          for (const turn of turns.values()) turn.controller.abort();
          turns.clear();
          sessions.clear();
        },
      };
    },
  };
}

export default { create };
