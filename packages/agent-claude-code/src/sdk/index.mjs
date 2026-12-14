import { addAbortListener } from 'node:events';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { readNdjson } from '../../../acp-runtime-utils/src/ndjson.mjs';
import { assistantTextEvent } from '../assistant-text-event.mjs';
import { claudeNativeOptions, detectClaudeNative } from '../native-configuration.mjs';
import { claudeCompaction, claudeInputTokens, claudeMcpStatus, claudeUsage } from '../observations.mjs';
import { readClaudeSdkCatalog } from './catalog-probe.mjs';
import { parseClaudeStableVersion } from './declared-catalog.mjs';
import { createSdkProcess } from './host-process.mjs';
import { runIsolatedText } from './isolated-text.mjs';
import { nativeProfileInitError, nativeProfileSdkOptions, readNativeProfileLaunch, readNativeProfileToolEvents } from './native-profile-launch.mjs';
import { ClaudeSdkTurnInputState, consumedClientInputIds, createSdkUserMessage } from './turn-input-state.ts';

const nativeIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const carrierMetadata = {
  defaultCarrier: 'sdk',
  supportedCarriers: ['sdk', 'cli'],
  supportsNativeTool: { sdk: true, cli: true },
};
const withCarrierMetadata = (state) => ({
  ...carrierMetadata,
  ...state,
  ...(state.status === 'ready' && { onboardingEligible: true }),
});

async function inspectPlannedSession(runtime, hostSessionId, signal) {
  let phase = 'preparation';
  let process;
  try {
    const coordinates = await runtime.prepare({ hostSessionId }, signal);
    const planId = (coordinates.existingProfile ? 'sdk-native-open' : 'sdk-open') +
      (coordinates.readOnly ? '-read-only' : '');
    phase = 'launch';
    process = await runtime.openProcess({ hostSessionId, planId }, signal);
    phase = 'inspection';
    await process.endInput();
    const [records, exits] = await Promise.all([
      Array.fromAsync(readNdjson(process.stdout)),
      Array.fromAsync(process.exit),
    ]);
    const inspection = exits[0]?.code === 0 && records.length === 1 ? records[0] : undefined;
    if (inspection?.available === true) return { coordinates };
    return inspection?.reason === 'subscription_login_required'
      ? { reason: 'Claude SDK requires a local subscription login or an explicitly selected managed API key account' }
      : {};
  } catch (error) {
    signal.throwIfAborted();
    if (error?.message === 'Agent existing profile inspection rejected launch (profile_not_private)')
      return { reason: 'The Claude SDK profile failed the local privacy check' };
    if (error?.message === 'Agent existing profile inspection rejected launch (workspace_unsafe)')
      return { reason: 'The Claude SDK workspace failed the local settings safety check' };
    return { reason: 'Claude SDK native session ' + phase + ' failed' };
  } finally {
    await process?.terminate();
  }
}

async function readPlannedBanner({ requestId, planId }, { nativeRuntime, signal }) {
  const process = await nativeRuntime.openProcess({ hostSessionId: requestId, planId }, signal);
  try {
    await process.endInput();
    const readBanner = async (stream) => {
      const decoder = new TextDecoder();
      let size = 0;
      let banner = '';
      for await (const chunk of stream) {
        size += chunk.byteLength;
        if (size > 16 * 1024) throw new Error('Claude version banner exceeded its limit');
        banner += decoder.decode(chunk, { stream: true });
      }
      return stripVTControlCharacters(banner + decoder.decode()).trim();
    };
    const [stdout, stderr, exits] = await Promise.all([
      readBanner(process.stdout), readBanner(process.stderr ?? []), Array.fromAsync(process.exit),
    ]);
    return exits[0]?.code === 0 ? stdout || stderr : '';
  } finally {
    await process.terminate();
  }
}

async function readPlannedDiscovery({ requestId, planId }, { nativeRuntime, signal }) {
  const process = await nativeRuntime.openProcess({ hostSessionId: requestId, planId }, signal);
  try {
    await process.endInput();
    const [records, exits] = await Promise.all([
      Array.fromAsync(readNdjson(process.stdout)),
      Array.fromAsync(process.exit),
      Array.fromAsync(process.stderr),
    ]);
    if (records.length !== 1 || exits[0]?.code !== 0) throw new Error('Claude SDK discovery is unavailable');
    return records[0];
  } finally {
    await process.terminate();
  }
}

export function createClaudeSdkAdapter(query) {
  const sessions = new Map();
  const activeTurns = new Map();
  const adapter = {
    actions: {
      describe: (input) => ({
        title: 'Claude Code SDK',
        input: { steer: true, readReceipt: true, inspect: true, ...(input?.initialReadReceipt === true ? { initialReadReceipt: true } : {}) },
      }),
      async detect(input, context) {
        if (input.planId) {
          try {
            const banner = await readPlannedBanner(input, context);
            const version = parseClaudeStableVersion(banner);
            const cliVersion = !version && parseClaudeStableVersion(banner, 0);
            if (cliVersion) {
              const cli = await detectClaudeNative(context, { requiresExplicitModel: true }, { status: 'ready', version: cliVersion });
              if (cli.status === 'ready') return withCarrierMetadata({
                ...cli, defaultCarrier: 'cli', supportedCarriers: ['cli'], supportsNativeTool: { sdk: false, cli: true },
              });
            }
            if (!version) return { status: 'unavailable', reason: 'claude_v2_native_executable_unavailable' };
            return withCarrierMetadata(await detectClaudeNative(context, { requiresExplicitModel: true, sdk: true }, { status: 'ready', version }));
          }
          catch {
            context.signal.throwIfAborted();
            return { status: 'unavailable', reason: 'claude_v2_native_executable_unavailable' };
          }
        }
        const state = await detectClaudeNative(context, { requiresExplicitModel: true, sdk: true });
        if (!state) return { status: 'unavailable' };
        const { reason, ...metadata } = state;
        return withCarrierMetadata(metadata);
      },
      options: claudeNativeOptions,
      catalog: (input, context) => input.planId
        ? readPlannedDiscovery(input, context)
        : readClaudeSdkCatalog(query, input, context),
      runIsolatedText,
      async fork({ sessionId }, { nativeRuntime, signal }) {
        const child = await nativeRuntime.openProcess({ hostSessionId: sessionId, planId: 'sdk-native-fork' }, signal);
        try {
          await child.endInput();
          const [records, exits] = await Promise.all([
            Array.fromAsync(readNdjson(child.stdout)), Array.fromAsync(child.exit),
          ]);
          if (records.length !== 1 || exits[0]?.code !== 0) throw new Error('Claude native fork did not complete');
          return records[0];
        } finally {
          await child.terminate();
        }
      },
      async compact({ sessionId }, context) {
        const { nativeRuntime, signal } = context;
        const prepared = await nativeRuntime.prepare({ hostSessionId: sessionId }, signal);
        if (!prepared.existingProfile || !prepared.readOnly || sessions.has(sessionId) || !nativeIdPattern.test(sessionId))
          throw new Error('Claude native compaction session is unavailable');
        sessions.set(sessionId, {
          cwd: prepared.cwd, model: prepared.model, nativeId: sessionId, planned: prepared,
        });
        let observed;
        let completed = false;
        try {
          for await (const event of adapter.actions.startTurn(
            { sessionId, invocationId: sessionId, prompt: '/compact', manualCompactionOnly: true }, context,
          )) {
            if (event.type === 'compaction_observed' && !observed) {
              await nativeRuntime.publishCompaction(event.observation, signal);
              observed = event.observation;
            }
            if (event.type === 'done') completed = event.outcome === 'completed';
          }
          if (!completed || !observed) throw new Error('Claude native session produced no manual compaction boundary');
          return observed;
        } finally {
          sessions.delete(sessionId);
        }
      },
      openSession(input, context) {
        if (activeTurns.has(input.sessionId))
          return { ok: false, code: 'session_busy', reason: 'Claude SDK session has an active turn' };
        const previous = sessions.get(input.sessionId);
        const nativeId = input.resume?.nativeSessionId ?? (previous?.cwd === input.cwd ? previous?.nativeId : undefined);
        const instructions = input.instructions ?? '';
        if (nativeId && !nativeIdPattern.test(nativeId)) {
          return { ok: false, code: 'resume_unavailable', reason: 'Invalid Claude SDK session ID' };
        }
        const nativeProfileLaunch = readNativeProfileLaunch(input.nativeProfileLaunch);
        if ((input.nativeProfileLaunch !== undefined && (!nativeProfileLaunch || !context?.nativeRuntime?.openProcess))
          || (previous && !isDeepStrictEqual(previous.nativeProfileLaunch, nativeProfileLaunch))) {
          return { ok: false, code: 'failed', reason: 'Claude native profile grant is unavailable' };
        }
        const opened = (planned) => {
          sessions.set(input.sessionId, { ...input, instructions, nativeId, nativeProfileLaunch, planned });
          // The SDK still verifies that the actual native process opens the selected identity.
          return { ok: true, binding: nativeId ? { state: 'bound', nativeSessionId: nativeId } : { state: 'pending_first_input' } };
        };
        const runtime = context?.nativeRuntime;
        if (!nativeProfileLaunch && runtime?.prepare && runtime.openProcess)
          return inspectPlannedSession(runtime, input.sessionId, context.signal).then(({ coordinates, reason }) => (
            coordinates ? opened(coordinates) : {
              ok: false,
              code: !reason && nativeId ? 'resume_unavailable' : 'failed',
              reason: reason ?? (nativeId ? 'Claude SDK could not verify the saved session' : 'Claude SDK native profile is not ready'),
            }
          ), () => {
            context.signal.throwIfAborted();
            return { ok: false, code: 'failed', reason: 'Claude SDK native session preflight failed' };
          });
        return opened();
      },
      async *startTurn(input, context) {
        const runtime = context?.nativeRuntime;
        const session = sessions.get(input.sessionId);
        if (!runtime?.openProcess || !session || activeTurns.has(input.sessionId)) {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_session_unavailable' };
          return;
        }
        if (input.nativeToolMode !== undefined && input.nativeToolMode !== 'native-read') {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_tool_mode_unsupported' };
          return;
        }
        let nativeProfile = session.nativeProfileLaunch;
        if (nativeProfile?.profileProof !== input.nativeProfileProof || (nativeProfile && input.nativeToolMode !== undefined)) {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_native_profile_grant_mismatch' };
          return;
        }
        const manualCompaction = input.manualCompactionOnly === true;
        if (manualCompaction && (input.prompt !== '/compact' || !session.nativeId ||
          !(nativeProfile?.permissionMode === 'plan' || session.planned?.readOnly))) {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_native_profile_grant_mismatch' };
          return;
        }
        const prepared = session.planned && await runtime.prepare({ hostSessionId: input.sessionId }, context.signal);
        const nativeRead = prepared ? prepared.workspaceRead === true : input.nativeToolMode === 'native-read';
        const planId = manualCompaction && prepared ? 'sdk-native-compact' :
          (prepared?.existingProfile ? 'sdk-native-turn' : 'sdk-turn') + (prepared?.readOnly ? '-read-only' : '');
        const controller = new AbortController();
        if (context.signal.aborted) controller.abort(context.signal.reason);
        const cancellation = addAbortListener(context.signal, () => controller.abort(context.signal.reason));
        const signal = controller.signal;
        const turn = {
          invocationId: input.invocationId,
          controller,
          child: undefined,
          inputs: new ClaudeSdkTurnInputState(),
          deliveries: new Map(),
          receipts: new Map(),
          interruptedInputs: new Map(),
        };
        const cancelInput = addAbortListener(signal, () => turn.inputs.close());
        activeTurns.set(input.sessionId, turn);
        const resume = session.nativeId;
        let queryStream;
        let failed = false;
        const pendingReplacements = new Set();
        const pendingReadCalls = new Set();
        const messageUsage = {};
        let lastTurnInputTokens, primaryModel;
        let settled = false;
        let exit;
        let errorCode = 'claude_sdk_turn_failed';
        let preopened;
        let appendInstructions;
        try {
          signal.throwIfAborted();
          if (prepared?.existingProfile) {
            preopened = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, signal);
            const frames = readNdjson(preopened.stdout);
            const { value } = await frames.next();
            nativeProfile = readNativeProfileLaunch(value?.profileOptions);
            if (!nativeProfile) throw new Error('Claude native profile preparation did not complete');
            if (typeof value.appendInstructions === 'string' && value.appendInstructions)
              appendInstructions = value.appendInstructions;
            preopened = {
              ...preopened,
              stdout: (async function* () {
                for await (const frame of frames) yield Buffer.from(JSON.stringify(frame) + '\n');
              })(),
            };
          }
          const instructions = [session.instructions, appendInstructions].filter((text) => text?.trim()).join('\n\n');
          queryStream = query({
            prompt: turn.inputs.input,
            options: {
              abortController: controller,
              cwd: session.cwd,
              pathToClaudeCodeExecutable: 'claude',
              env: { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
              ...(instructions && { systemPrompt: { type: 'custom', prompt: instructions, snapshot: false } }),
              model: session.model,
              effort: session.effort,
              ...(resume ? { resume } : {}),
              ...(nativeProfile ? nativeProfileSdkOptions(nativeProfile) : {
                tools: nativeRead ? ['Read'] : [],
                mcpServers: {},
                strictMcpConfig: true,
                settingSources: [],
                permissionMode: nativeRead ? 'default' : 'plan',
              }),
              spawnClaudeCodeProcess({ args, signal: spawnSignal }) {
                if (turn.child) throw new Error('Claude SDK requested more than one process');
                const hostSessionId = input.sessionId;
                turn.child = createSdkProcess(async () => {
                  if (!session.planned) return runtime.openProcess({ hostSessionId, args }, spawnSignal);
                  const process = preopened ?? await runtime.openProcess({ hostSessionId, planId }, spawnSignal);
                  try {
                    if (!manualCompaction) {
                      await runtime.recordPreparedInput({
                        nativeInstructions: session.instructions,
                        declaredServerNames: nativeProfile?.mcpServerNames ?? [],
                        ...(appendInstructions && { appendInstructions }),
                        ...((nativeProfile ? nativeProfile.permissionMode === 'plan' : !nativeRead) && { readOnly: true }),
                      }, spawnSignal);
                    }
                    await process.write(Buffer.from(JSON.stringify({ args }) + '\n'));
                    return process;
                  } catch (error) {
                    await process.terminate();
                    throw error;
                  }
                });
                return turn.child.process;
              },
            },
          });
          turn.query = queryStream;
          const content = input.imageBlocks?.length
            ? [...(input.prompt.trim() ? [{ type: 'text', text: input.prompt }] : []), ...input.imageBlocks]
            : input.prompt;
          const primary = createSdkUserMessage(content, resume ?? '');
          if (typeof input.initialDeliveryId === 'string') turn.receipts.set(primary.uuid, input.initialDeliveryId);
          turn.inputs.push(primary);
          const textBoundary = {};
          let primaryMessageOpen = false;
          for await (const event of queryStream) {
            if (signal.aborted && !turn.initialized) break;
            if (event.type === 'system' && event.subtype === 'init') {
              const id = event.session_id;
              if (typeof id !== 'string' || !nativeIdPattern.test(id) || (session.nativeId && session.nativeId !== id)) {
                errorCode = 'claude_sdk_native_session_mismatch';
                break;
              }
              if (nativeProfile) {
                const initError = nativeProfileInitError(nativeProfile, event);
                if (initError) { errorCode = initError; break; }
              }
              const firstBinding = !session.nativeId;
              session.nativeId = id;
              turn.initialized = true;
              if (firstBinding && !signal.aborted) yield { type: 'native_bound', nativeSessionId: id };
              const status = claudeMcpStatus(event);
              if (status) yield status;
              continue;
            }
            if (!turn.initialized) continue;
            if (event.session_id && event.session_id !== session.nativeId) {
              errorCode = 'claude_sdk_native_session_mismatch';
              break;
            }
            // Claude may echo an unread input's UUID in a synthetic assistant frame.
            if (event.type === 'assistant' &&
                (event.is_api_error_message === true || event.message.model === '<synthetic>')) {
              continue;
            }
            for (const uuid of consumedClientInputIds(event)) {
              if (signal.aborted) break;
              const deliveryId = turn.receipts.get(uuid);
              if (deliveryId !== undefined) {
                turn.receipts.delete(uuid);
                const delivery = turn.deliveries.get(deliveryId);
                if (delivery) delivery.read = true;
                yield { type: 'input_read', deliveryId };
              }
            }
            if (signal.aborted) break;
            const compaction = claudeCompaction(event, session.nativeId);
            if (compaction && (!manualCompaction || event.compact_metadata?.trigger === 'manual')) yield compaction;
            turn.inputs.observeSessionState(event);
            if (event.type === 'stream_event' && !event.parent_tool_use_id) {
              if (event.event.type === 'message_start') primaryMessageOpen = event.event.message.model !== '<synthetic>';
              if (event.event.type === 'message_stop' && primaryMessageOpen) {
                primaryMessageOpen = false;
                yield { type: 'agent_loop' };
              }
            }
            if (nativeProfile) yield* readNativeProfileToolEvents(event);
            if (event.type === 'assistant') {
              if (!event.parent_tool_use_id) {
                primaryModel = event.message.model;
                lastTurnInputTokens = claudeInputTokens(event.message.usage) ?? lastTurnInputTokens;
              }
              for (const [index, content] of event.message.content.entries()) {
                const text = assistantTextEvent(event, content, index, textBoundary);
                if (text) yield text;
                if (nativeRead && content.type === 'tool_use' && content.name === 'Read' && !pendingReadCalls.has(content.id)) {
                  pendingReadCalls.add(content.id);
                  yield { type: 'tool_call', callId: content.id, name: content.name };
                }
              }
            } else if (nativeRead && event.type === 'user' && Array.isArray(event.message.content)) {
              for (const content of event.message.content) {
                if (content.type === 'tool_result' && pendingReadCalls.delete(content.tool_use_id)) {
                  yield { type: 'tool_result', callId: content.tool_use_id, status: content.is_error ? 'error' : 'ok' };
                }
              }
            } else if (event.type === 'result') {
              const consumed = consumedClientInputIds(event);
              const replacements = consumed.map((uuid) => turn.interruptedInputs.get(uuid)).filter(Boolean);
              consumed.forEach((uuid) => {
                pendingReplacements.delete(uuid);
                turn.interruptedInputs.delete(uuid);
              });
              if (event.subtype !== 'success' || event.is_error) {
                if (event.terminal_reason === 'aborted_streaming' && replacements.length) {
                  replacements.forEach((uuid) => pendingReplacements.add(uuid));
                } else {
                  failed = true;
                  if (event.terminal_reason === 'api_error') errorCode = 'claude_sdk_api_error';
                }
              }
              for (const [key, value] of Object.entries(claudeUsage(event, lastTurnInputTokens, primaryModel) ?? {})) {
                if (['lastTurnInputTokens', 'contextUsedTokens', 'contextWindowSize', 'costEstimated'].includes(key))
                  messageUsage[key] = value;
                else messageUsage[key] = (messageUsage[key] ?? 0) + value;
              }
              turn.inputs.settleResult(event);
            }
            if (!turn.inputs.isAccepting) {
              settled = true;
              break;
            }
          }
        } catch {
          // Provider exceptions may contain private process or account details.
        } finally {
          cancellation[Symbol.dispose]();
          cancelInput[Symbol.dispose]();
          turn.inputs.close();
          queryStream?.close();
          if (preopened && !turn.child) await preopened.terminate();
          exit = await turn.child?.exited.catch(() => undefined);
          activeTurns.delete(input.sessionId);
        }
        if (turn.child && !exit) {
          yield { type: 'done', outcome: 'failed', errorCode: 'claude_sdk_exit_unconfirmed' };
          return;
        }
        if (signal.aborted) {
          yield { type: 'done', outcome: 'cancelled' };
          return;
        }
        if (!turn.initialized || !settled || failed || pendingReplacements.size > 0 || exit?.code !== 0) {
          if (errorCode === 'claude_sdk_api_error') {
            yield { type: 'error', code: errorCode, disposition: 'terminal', message: 'Claude API request failed.' };
          }
          yield { type: 'done', outcome: 'failed', errorCode };
          return;
        }
        yield { type: 'done', outcome: 'completed', messageUsage };
      },
      input({ sessionId, invocationId, deliveryId, text, images, force }, context) {
        if (images?.length) return { status: 'rejected', reason: 'invalid_input' };
        const turn = activeTurns.get(sessionId);
        if (!turn?.initialized || turn.invocationId !== invocationId ||
            turn.controller.signal.aborted || context?.signal.aborted || !turn.inputs.isAccepting)
          return { status: 'turn_ended' };
        if (!text.trim()) return { status: 'rejected', reason: 'invalid_input' };
        const existing = turn.deliveries.get(deliveryId);
        if (existing)
          return existing.text === text && existing.force === Boolean(force)
            ? existing.result : { status: 'rejected', reason: 'invalid_input' };

        const result = (async () => {
          turn.inputs.beginDispatch();
          try {
            const message = createSdkUserMessage(text, sessions.get(sessionId).nativeId);
            if (force) {
              const signal = AbortSignal.any([
                turn.controller.signal,
                ...(context ? [context.signal] : []),
                AbortSignal.timeout(8_000),
              ]);
              signal.throwIfAborted();
              const owned = turn.inputs.providerOwnedInputIds();
              const interrupted = Promise.withResolvers();
              const abort = addAbortListener(signal, () => interrupted.reject(signal.reason));
              try {
                const receipt = await Promise.race([turn.query.interrupt(), interrupted.promise]);
                const stillQueued = receipt?.still_queued;
                // An older CLI cannot identify survivors in a multi-input query.
                const affected = Array.isArray(stillQueued)
                  ? owned.filter((uuid) => !stillQueued.includes(uuid))
                  : owned.length === 1 ? owned : [];
                affected.forEach((uuid) => {
                  if (!turn.interruptedInputs.has(uuid)) turn.interruptedInputs.set(uuid, message.uuid);
                });
              } finally {
                abort[Symbol.dispose]();
              }
              signal.throwIfAborted();
            }
            if (!turn.inputs.push(message)) return { status: 'turn_ended' };
            turn.receipts.set(message.uuid, deliveryId);
            return { status: 'accepted' };
          } catch {
            return { status: 'rejected', reason: 'provider_rejected' };
          } finally {
            turn.inputs.finishDispatch();
          }
        })();
        turn.deliveries.set(deliveryId, { text, force: Boolean(force), result, read: false });
        return result;
      },
      async inspectInput({ sessionId, invocationId, deliveryId }) {
        const turn = activeTurns.get(sessionId);
        if (!turn?.initialized || turn.invocationId !== invocationId || turn.controller.signal.aborted) return 'unknown';
        const delivery = turn.deliveries.get(deliveryId);
        if (!delivery) return turn.inputs.isAccepting ? 'not_accepted' : 'unknown';
        const result = await delivery.result;
        if (delivery.read) return 'accepted';
        return result.status === 'accepted' ? 'unknown' : 'not_accepted';
      },
      cancel(input) {
        const turn = activeTurns.get(input.sessionId);
        if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
        turn.controller.abort();
        return { ok: true };
      },
      async release(input) {
        const turn = activeTurns.get(input.sessionId);
        turn?.controller.abort();
        const exit = await turn?.child?.exited.catch(() => undefined);
        if (turn?.child && !exit) return { ok: false, code: 'failed', reason: 'Claude SDK process exit is unavailable' };
        sessions.delete(input.sessionId);
        return { ok: true };
      },
    },
    async stop() {
      const turns = [...activeTurns.values()];
      for (const turn of turns) turn.controller.abort();
      await Promise.allSettled(turns.map((turn) => turn.child?.exited));
      sessions.clear();
    },
  };
  return adapter;
}

export default {
  create: () => ({
    async start() {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      return createClaudeSdkAdapter(query);
    },
  }),
};
