import { PassThrough } from 'node:stream';
import plugin from '../../src/app-server/index.mjs';
import { codexServedModelPrefix } from '../../src/native-served-model.mjs';

export const signal = new AbortController().signal;
export const member = { sessionId: 'host-session', cwd: 'G:/isolated-project', instructions: 'Answer briefly.' };
export const turn = { sessionId: member.sessionId, invocationId: 'host-turn', prompt: 'Say hello.' };
export const nativeThread = 'native-thread';
export const nativeTurn = 'native-turn';

export function fixture({
  resumeThread = nativeThread,
  resumeFrames = [],
  onResume,
  onAccountRead,
  onThreadRead,
  resumePreferences = { model: 'gpt-5.2', reasoningEffort: 'medium' },
  initializeUserAgent = 'clowder-ai/0.173.0 (Windows; x86_64)',
  onInitialize,
  interrupted = false,
  holdTurn = false,
  onTurnStart,
  onSteer,
  steerAcknowledgement = { turnId: nativeTurn },
  disconnect = false,
  configResponse = { config: { mcp_servers: {} }, origins: {} },
  acknowledgement = { turn: { id: nativeTurn, status: 'inProgress' } },
} = {}) {
  const processes = [];
  const starts = [];
  const nextResumeFrames = [...resumeFrames];
  const turnRequested = Promise.withResolvers();
  const interruptRequested = Promise.withResolvers();
  const context = {
    signal,
    nativeRuntime: {
      async openProcess(plan, openedSignal) {
        starts.push({ plan, openedSignal });
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const exited = Promise.withResolvers();
        const writes = [];
        const lifecycle = { ended: false, terminated: false };
        const send = (envelope) => {
          const bytes = Buffer.from(JSON.stringify(envelope) + '\n');
          const split = bytes.indexOf(Buffer.from('猫')) + 1;
          if (split > 0) stdout.write(bytes.subarray(0, split));
          stdout.write(bytes.subarray(split));
        };
        const sendModel = (facts) => stdout.write(codexServedModelPrefix + JSON.stringify(facts) + '\n');
        const terminal = (threadId, turnId, status) =>
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
        const finish = () => {
          stdout.end();
          stderr.end();
          exited.resolve({ code: 0, signal: null });
        };
        const process = {
          stdout,
          stderr,
          async write(bytes) {
            const message = JSON.parse(Buffer.from(bytes).toString('utf8'));
            writes.push(message);
            const reply = (result) => send({ id: message.id, result });
            if (message.method === 'initialize') {
              if (onInitialize) onInitialize({ message, reply, send });
              else reply({ userAgent: initializeUserAgent });
            }
            if (message.method === 'configRequirements/read') reply({ requirements: null });
            if (message.method === 'account/read') onAccountRead?.({ message, reply, send });
            if (message.method === 'thread/read') onThreadRead?.({ message, reply, send });
            if (message.method === 'config/read') {
              if (configResponse === null) send({ id: message.id, error: { code: -32601, message: 'Config unavailable' } });
              else reply(configResponse);
            }
            if (message.method === 'thread/start') reply({ thread: { id: nativeThread } });
            if (message.method === 'thread/resume') {
              const frame = nextResumeFrames.shift();
              if (frame === undefined) reply({ thread: { id: resumeThread }, ...resumePreferences });
              else if (frame !== null) send({ id: message.id, ...frame });
              onResume?.();
            }
            if (message.method === 'turn/start') {
              turnRequested.resolve();
              if (onTurnStart) return onTurnStart({ message, reply, send, sendModel });
              if (!interrupted && !holdTurn) {
                send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: nativeThread, turnId: nativeTurn } });
                send({ method: 'item/agentMessage/delta', params: { threadId: 'foreign', turnId: nativeTurn, delta: 'wrong' } });
                terminal('foreign', nativeTurn, 'failed');
                terminal(nativeThread, 'old-turn', 'failed');
                send({ method: 'item/agentMessage/delta', params: { threadId: nativeThread, turnId: nativeTurn, itemId: 'one', delta: '你好，猫' } });
                send({ method: 'item/completed', params: { threadId: nativeThread, turnId: nativeTurn, item: { id: 'one', type: 'agentMessage', text: '你好，猫' } } });
                if (!disconnect) terminal(nativeThread, nativeTurn, 'completed');
              }
              if (acknowledgement) reply(acknowledgement);
              else send({ id: message.id, error: { code: -32603, message: 'Turn rejected' } });
              if (disconnect) finish();
            }
            if (message.method === 'turn/steer') {
              if (onSteer) return onSteer({ message, reply, send });
              if (steerAcknowledgement) reply(steerAcknowledgement);
              else send({ id: message.id, error: { code: -32603, message: 'Steer rejected' } });
            }
            if (message.method === 'turn/interrupt') {
              reply({});
              interruptRequested.resolve();
            }
          },
          async endInput() {
            lifecycle.ended = true;
            finish();
          },
          exit: (async function* () { yield await exited.promise; })(),
          async terminate() {
            lifecycle.terminated = true;
            finish();
          },
        };
        processes.push({ writes, lifecycle, terminal, send, disconnect: finish });
        return process;
      },
    },
  };
  const running = plugin.create().start();
  return { ...running, context, processes, starts, turnRequested, interruptRequested };
}
