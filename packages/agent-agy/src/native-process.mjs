import { addAbortListener } from 'node:events';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';

const nativeKey = /^[a-z0-9][a-z0-9_-]{0,199}$/i;

/** The selected signed process plan fixes the identity fields and the exact bytes of the first input. */
export async function* runAgyNativeProcess(child, expected, signal, recordPreparedInput) {
  let terminated;
  let exited = false;
  const terminate = () => (terminated ??= child.terminate());
  const cancellation = addAbortListener(signal, () => void terminate().catch(() => undefined));
  const stderr = (async () => {
    for await (const _chunk of child.stderr) {
      // Keep native diagnostics out of the projected agent stream.
    }
  })();
  void stderr.catch(() => undefined);
  const exit = (async () => {
    for await (const result of child.exit) {
      exited = true;
      return result;
    }
  })();
  void exit.catch(() => undefined);
  let bound;
  let prepared;
  try {
    signal.throwIfAborted();
    for await (const value of readNdjson(child.stdout)) {
      signal.throwIfAborted();
      if (typeof value?.event !== 'string' || !value.event.trim()) {
        throw new Error('AGY native stream contains an unrecognized or malformed event envelope');
      }
      if (value.event === 'launch_prepared' && recordPreparedInput && !prepared && !bound) {
        prepared = value;
        continue;
      }
      if (value.event === 'init') {
        if (recordPreparedInput && !prepared) throw new Error('AGY native launch preparation is unavailable');
        const launch = prepared ?? expected;
        const init = value.init;
        const sessionId = value.conversation_id;
        if (
          bound ||
          !nativeKey.test(typeof sessionId === 'string' ? sessionId : '') ||
          (expected.nativeSessionId && expected.nativeSessionId !== sessionId) ||
          (launch.agentName === undefined ? init?.agent !== undefined && init.agent !== '' : init?.agent !== launch.agentName) ||
          init?.cwd !== launch.cwd ||
          init?.model !== launch.model ||
          init?.permission_mode !== launch.permissionMode ||
          (init.tools !== undefined && (!Array.isArray(init.tools) || init.tools.some((tool) => typeof tool !== 'string' || !tool.trim())))
        ) throw new Error('AGY native init disagrees with the admitted session, agent, cwd, model, permission mode, or tool list');
        bound = sessionId;
        if (recordPreparedInput) await recordPreparedInput({ nativeInstructions: prepared.nativeInstructions }, signal);
        yield { kind: 'record', value };
        signal.throwIfAborted();
        await child.writeFrozenInput();
        await child.endInput();
        continue;
      } else if (!bound || (value.event === 'result' && value.result?.conversation_id !== bound)) {
        throw new Error('AGY native event lacks its verified conversation');
      }
      yield { kind: 'record', value };
    }
    const result = await exit;
    if (!result) throw new Error('AGY native exit is unconfirmed');
    await stderr;
    yield { kind: 'exit', code: signal.aborted || result.signal !== null ? null : result.code };
  } finally {
    cancellation[Symbol.dispose]();
    if (!exited) await terminate();
  }
}

export async function readAgyNativeRecord(child, signal) {
  const inspect = (async () => {
    const frames = readNdjson(child.stdout);
    const { value, done } = await frames.next();
    if (done || !(await frames.next()).done) return undefined;
    return value;
  })();
  try {
    const [frame, result] = await Promise.all([
      inspect,
      Array.fromAsync(child.exit).then(([result]) => result),
      (async () => { for await (const _chunk of child.stderr) { /* drained */ } })(),
    ]);
    signal.throwIfAborted();
    return { frame, result };
  } finally {
    await child.terminate();
  }
}

export async function inspectAgyNativeProcess(child, signal) {
  const { frame, result } = await readAgyNativeRecord(child, signal);
  if (result?.code === 0 && frame?.event === 'binding') return { ok: true, nativeSessionId: frame.nativeSessionId };
  return { ok: false, setupRequired: frame?.code === 'AGY_NATIVE_SETUP_REQUIRED' };
}
