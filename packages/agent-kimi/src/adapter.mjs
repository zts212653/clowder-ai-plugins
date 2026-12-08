import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import declaration from '../agent-adapter-v2.json' with { type: 'json' };
import { streamKimiAcpTurn } from './kimi-acp-turn.mjs';
import { normalizeKimiEvent } from './kimi-events.mjs';
import { buildKimiLaunchArguments } from './kimi-launch.mjs';
import { parseKimiCliUsageOutput } from './kimi-quota.mjs';

const capabilities = { carriers: declaration.adapters[0].carriers };
const portMissing = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };

// Inspect only ordinary local profile files. Reuse the model catalog for the option list.
async function readLocalProfileFile(path, signal) {
  const info = await lstat(path);
  if (info.isFile() && info.size > 0 && info.size <= 256 * 1024) {
    return readFile(path, { encoding: 'utf8', signal });
  }
}

async function kimiProfileRequirements(signal) {
  const nativeHome = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
  const home = process.env.KIMI_CODE_HOME || join(nativeHome || homedir(), '.kimi-code');
  try {
    const config = await readLocalProfileFile(join(home, 'config.toml'), signal);
    if (!config) return { requiresSetup: true };
    // Recognize the model sections written by Kimi Code without treating arbitrary TOML as a configured route.
    if (config.includes('"""') || config.includes("'''")) return { requiresSetup: true };
    const models = config.split(/(?=^[ \t]*\[)/mu).flatMap((section) => {
      const header = /^[ \t]*\[models\.(?:"([^"\\\r\n]+)"|'([^'\r\n]+)'|([\w-]+))\][ \t]*(?:#.*)?\r?$/u
        .exec(section.split('\n', 1)[0]);
      if (!header || !/^[ \t]*provider[ \t]*=[ \t]*["'][^"'\r\n]+["']/mu.test(section) ||
        !/^[ \t]*model[ \t]*=[ \t]*["'][^"'\r\n]+["']/mu.test(section)) return [];
      const [, quoted, literal, bare] = header;
      return [quoted ?? literal ?? bare];
    });
    if (!models.length) return { requiresSetup: true };

    // A version probe and a model table do not establish a native login.
    const raw = await readLocalProfileFile(join(home, 'credentials', 'kimi-code.json'), signal);
    const credential = raw && JSON.parse(raw);
    if (![credential?.access_token, credential?.refresh_token].some((value) =>
      typeof value === 'string' && Boolean(value.trim()),
    )) return { requiresSetup: true };

    const [preamble] = config.split(/^[ \t]*\[/mu, 1);
    const [, quoted, literal] = /^[ \t]*default_model[ \t]*=[ \t]*(?:"([^"\\\r\n]+)"|'([^'\r\n]+)')[ \t]*(?:#.*)?$/mu
      .exec(preamble) ?? [];
    return {
      requiresSetup: false,
      ...(!models.includes(quoted ?? literal) && { requiresExplicitModel: true }),
    };
  } catch {
    signal.throwIfAborted();
    return { requiresSetup: true };
  }
}


async function readKimiModelOptions({ model }, context) {
  const readCatalog = context?.nativeRuntime?.readCatalog;
  if (!readCatalog) throw new Error('catalog_unavailable');
  const { defaultModel, thinkingEnabled, models: rows } = await readCatalog(context.signal);
  const models = rows.map(({ alias, defaultEffort, efforts }) => ({
    value: alias,
    label: alias,
    defaultEffort,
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
            if (state.status !== 'ready') return state;
            return { ...state, capabilities, ...(await kimiProfileRequirements(context.signal)) };
          },
          async options(input, context) {
            const { defaultModel, defaultEffort, models, selected } = await readKimiModelOptions(input, context);
            return {
              models: models.map(({ value, label, efforts }) => ({ value, label, efforts })),
              ...(defaultModel ? { configuredModel: defaultModel } : {}),
              ...(defaultEffort ? { configuredEffort: defaultEffort } : {}),
              ...(selected ? { effortOptions: selected.efforts } : {}),
              capabilities,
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
              defaultEffort,
              ...(defaultModel ? { defaultModelSource: 'tool_config' } : {}),
              ...(defaultEffort ? { defaultEffortSource: 'tool_config' } : {}),
              selectedModel,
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
            // Match the fingerprint format used by existing Kimi members.
            const fingerprint = createHash('sha256').update(input.instructions).digest('hex').slice(0, 16);
            const prepared = await runtime.prepare({
              hostSessionId: input.sessionId,
              resumeNativeSessionId: input.resume?.nativeSessionId,
              instructions: input.instructions,
            }, context.signal);
            const resume = input.resume?.nativeSessionId;
            if (resume && prepared.nativeSessionId !== resume) {
              return { ok: false, code: runtime.acp ? 'failed' : 'resume_unavailable', reason: 'Kimi session identity unavailable' };
            }
            if (resume && prepared.sessionFingerprint !== fingerprint) {
              const identityStatus = prepared.sessionFingerprint === undefined ? 'unverifiable' : 'stale';
              return { ok: false, code: runtime.acp ? 'failed' : 'resume_unavailable', reason: 'Kimi session identity changed', identityStatus };
            }
            if (!resume && !prepared.agentFile)
              return { ok: false, code: 'failed', reason: 'Kimi agent file is unavailable' };
            sessions.set(input.sessionId, {
              nativeSessionId: resume,
              agentFile: prepared.agentFile,
              model: input.model,
              fingerprint,
            });
            const binding = resume
              ? { state: 'bound', nativeSessionId: resume }
              : { state: 'pending_first_input' };
            return { ok: true, binding };
          },
          async *startTurn(input, context) {
            const runtime = context?.nativeRuntime;
            const session = sessions.get(input.sessionId);
            if (!session || turns.has(input.sessionId) || (session.acp ? !runtime?.acp : !runtime?.run)) throw new Error('Kimi session unavailable');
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
              const { args } = buildKimiLaunchArguments({
                prompt: input.prompt,
                imageAccessDirs: [],
                model: session.model,
                resumeSessionId: session.nativeSessionId,
                agentFile: session.nativeSessionId ? undefined : session.agentFile,
              });
              const stream = await runtime.run({ hostSessionId: input.sessionId, args }, signal);
              for await (const frame of stream) {
                if (frame.kind === 'exit') {
                  const outcome = signal.aborted ? 'cancelled' : frame.code === 0 && replySeen ? 'completed' : 'failed';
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
