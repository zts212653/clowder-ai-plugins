import { addAbortListener } from 'node:events';
import { PassThrough } from 'node:stream';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';

const openProbeCloseGraceMs = 12_000;

export async function openPlannedDsh(runtime, sessionId, planId, signal) {
  const child = await runtime.openProcess({ hostSessionId: sessionId, planId }, signal);
  const ready = Promise.withResolvers();
  const frames = new PassThrough({ objectMode: true });
  const pending = new Map();
  let sequence = 0;
  let closing;
  let releasing;
  const retire = () => (closing ??= child.terminate());
  const cancel = addAbortListener(signal, () => void retire().catch(() => {}));
  const stderr = (async () => { for await (const _chunk of child.stderr) {} })();
  void stderr.catch(() => {});
  const exit = Array.fromAsync(child.exit);
  void exit.catch(() => {});
  const pump = (async () => {
    for await (const message of readNdjson(child.stdout)) {
      if (message.event === 'ready' || message.event === 'failure' || message.event === 'history') {
        ready.resolve(message);
        if (message.event === 'failure' && !frames.writableEnded)
          frames.end({ kind: 'terminal', stopReason: 'refusal', finalResponse: false, errorCode: message.result.reason });
      } else if (message.event === 'reply') {
        const reply = pending.get(message.id);
        if (message.failed) reply?.reject(new Error('The DeepSeek Harness control request failed'));
        else reply?.resolve(message.result);
      } else if (message.event === 'frame' && !frames.writableEnded) {
        if (message.frame.kind === 'terminal') frames.end(message.frame);
        else frames.write(message.frame);
      }
    }
  })().finally(() => {
    const error = new Error('DeepSeek Harness native connection closed');
    ready.reject(error);
    if (!frames.writableEnded) frames.end();
    for (const request of pending.values()) request.reject(error);
  });
  void pump.catch(() => {});
  function release({ retireStalled = false } = {}) {
    return (releasing ??= (async () => {
      let graceTimer;
      try {
        const cooperative = (async () => {
          if (!closing) await child.endInput();
          await pump;
          await stderr;
          const [result] = await exit;
          if (!signal.aborted && (result?.code !== 0 || result.signal !== null))
            throw new Error('DeepSeek Harness native exit is unconfirmed');
          return true;
        })();
        if (retireStalled) {
          const graceElapsed = new Promise((resolve) => {
            graceTimer = setTimeout(resolve, openProbeCloseGraceMs, false).unref();
          });
          await Promise.race([cooperative, graceElapsed]);
        } else {
          await cooperative;
        }
      } finally {
        clearTimeout(graceTimer);
        await retire();
        cancel[Symbol.dispose]();
      }
    })());
  }
  try {
    const status = await ready.promise;
    if (status.event === 'failure' || status.event === 'history') {
      await release();
      return status.result;
    }
    if (planId === 'saved-acp-open') {
      // A ready-only probe hands a stalled cooperative close to the same Host Job.
      await release({ retireStalled: true });
      signal.throwIfAborted();
      return status;
    }
    async function call(method, params, requested = signal) {
      const scoped = AbortSignal.any([requested, signal, AbortSignal.timeout(3_000)]);
      scoped.throwIfAborted();
      const id = ++sequence;
      const reply = Promise.withResolvers();
      pending.set(id, reply);
      const listener = addAbortListener(scoped, () => reply.reject(scoped.reason));
      try {
        await child.write(Buffer.from(JSON.stringify({ id, method, params }) + '\n'));
        return await reply.promise;
      } finally {
        pending.delete(id);
        listener[Symbol.dispose]();
      }
    }
    return {
      ...status,
      acp: {
        input: (input, requested) => call('input', input, requested),
        inspectInput: (input, requested) => call('inspectInput', input, requested),
        readConfiguration: (input, requested) => call('readConfiguration', input, requested),
        setConfiguration: (input, requested) => call('setConfiguration', input, requested),
        async prompt(_input, requested) {
          await runtime.recordPreparedInput({
            nativeInstructions: status.nativeInstructions,
            ...(status.appendInstructions && { appendInstructions: status.appendInstructions }),
            declaredServerNames: status.declaredServerNames,
          }, requested);
          await child.writeFrozenInput();
          return frames;
        },
        cancel: () => call('cancel'),
        release,
      },
    };
  } catch (error) {
    await retire();
    cancel[Symbol.dispose]();
    throw error;
  }
}
