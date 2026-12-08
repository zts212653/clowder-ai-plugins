import { addAbortListener } from 'node:events';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';

export async function readPlannedOpenCodeHistory({ nativeRuntime, signal }, sessionId, planId) {
  const child = await nativeRuntime.openProcess({ hostSessionId: sessionId, planId }, signal);
  let stopping;
  const terminate = () => (stopping ??= child.terminate());
  const abort = addAbortListener(signal, () => void terminate().catch(() => {}));
  try {
    await child.endInput();
    const [rows, exits] = await Promise.all([
      Array.fromAsync(readNdjson(child.stdout)),
      Array.fromAsync(child.exit),
      (async () => {
        for await (const _chunk of child.stderr) {
        }
      })(),
    ]);
    signal.throwIfAborted();
    if (rows.length !== 1 || exits.length !== 1 || exits[0].code !== 0 || exits[0].signal !== null)
      throw new Error('OpenCode native history unavailable');
    return rows[0];
  } finally {
    abort[Symbol.dispose]();
    await terminate();
  }
}
