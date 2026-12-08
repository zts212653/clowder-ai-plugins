import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { formatKimiTurnFailure } from './kimi-native-turn-ledger.ts';

function observeProcess(child) {
  const exit = Array.fromAsync(child.exit).then(([result]) => result);
  void exit.catch(() => undefined);
  void (async () => { for await (const _chunk of child.stderr) { /* Host owns stderr diagnostics. */ } })().catch(() => undefined);
  return { records: readNdjson(child.stdout), exit };
}

export async function inspectKimiPrint(runtime, hostSessionId, signal) {
  const child = await runtime.openProcess({ hostSessionId, planId: 'kimi-print-open' }, signal);
  const { records, exit } = observeProcess(child);
  try {
    const { value } = await records.next();
    return (await records.next()).done && (await exit)?.code === 0 && value?.event === 'print_session'
      ? value : undefined;
  } finally {
    await child.terminate();
  }
}

export async function* runKimiPrint(runtime, input, session, signal) {
  const child = await runtime.openProcess({ hostSessionId: input.sessionId, planId: 'kimi-print-turn' }, signal);
  const { records, exit } = observeProcess(child);
  let failure;
  try {
    const { value } = await records.next();
    if (value?.event !== 'print_prepared' || value.credentialVersion !== session.credentialVersion)
      throw new Error('Kimi managed launch is unavailable or changed');
    await runtime.recordPreparedInput({
      nativeInstructions: value.nativeInstructions,
      ...(value.promptSuffix ? { promptSuffix: value.promptSuffix } : {}),
      ...(value.nativeModel ? { nativeModel: value.nativeModel } : {}),
      ...(value.nativeEffort ? { nativeEffort: value.nativeEffort } : {}),
    }, signal);
    await child.writeFrozenInput();
    await child.endInput();
    for await (const record of records) {
      if (record.event === 'print_frame') yield { kind: 'record', value: record.value };
      else if (record.event === 'print_failure') failure = formatKimiTurnFailure(record.failure);
      else throw new Error('Kimi native process returned an unexpected frame');
    }
    const status = await exit;
    yield { kind: 'exit', code: status?.code, ...(failure ? { failure } : {}) };
  } finally {
    await child.terminate();
  }
}
