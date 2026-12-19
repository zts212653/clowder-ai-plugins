import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { formatKimiTurnFailure } from './kimi-native-turn-ledger.ts';

function observeProcess(child) {
  const exit = Array.fromAsync(child.exit).then(([result]) => result);
  void exit.catch(() => undefined);
  void (async () => { for await (const _chunk of child.stderr) { /* Host owns stderr diagnostics. */ } })().catch(() => undefined);
  return { records: readNdjson(child.stdout), exit };
}

export async function inspectKimiProcess(runtime, hostSessionId, carrier, plan, signal) {
  const planId = plan?.scopedMember
    ? 'kimi-' + carrier + '-scoped-open'
    : 'kimi-' + carrier + '-open' + (plan?.readOnly ? '-read-only' : '');
  const child = await runtime.openProcess({ hostSessionId, planId }, signal);
  const { records, exit } = observeProcess(child);
  try {
    const { value } = await records.next();
    return (await records.next()).done && (await exit)?.code === 0 && value?.event === carrier + '_session'
      ? value : undefined;
  } finally {
    await child.terminate();
  }
}

export async function* runKimiAcp(runtime, input, session, signal) {
  const planId = session.scopedMember ? 'kimi-acp-scoped-turn'
    : session.workspace ? 'kimi-workspace-turn' : 'kimi-acp-turn' + (session.readOnly ? '-read-only' : '');
  const child = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, signal);
  const { records, exit } = observeProcess(child);
  try {
    const { value } = await records.next();
    const { event, nativeSessionId, forkable, ...prepared } = value ?? {};
    if (event !== 'acp_bound' || !/^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(nativeSessionId) ||
        (session.nativeSessionId && session.nativeSessionId !== nativeSessionId))
      throw new Error('Kimi ACP returned a different conversation');
    await runtime.recordPreparedInput(prepared, signal);
    if (!session.nativeSessionId) {
      session.nativeSessionId = nativeSessionId;
      session.forkable = forkable === true;
      yield { kind: 'binding', nativeSessionId };
    }
    if (signal.aborted) return;
    await child.writeFrozenInput();
    await child.endInput();
    let terminal;
    for await (const record of records) {
      if (record.event === 'acp_rejected') {
        if (record.stage === 'session_close') throw new Error('Kimi ACP session close failed');
        if (record.stage === 'native_exit') throw new Error('Kimi ACP native process did not close cleanly');
        throw new Error('Kimi ACP native request failed');
      }
      if (record.event !== 'acp_frame') throw new Error('Kimi ACP returned an unexpected frame');
      if (terminal) continue;
      if (record.frame.kind === 'terminal') terminal = record.frame;
      else yield record.frame;
    }
    // The Host process port reports exit only after verifying retirement.
    const status = await exit;
    const signalExit = status?.code === null && (status.signal === 'SIGTERM' || status.signal === 'SIGKILL');
    const supervisedExit = process.platform !== 'win32' && (status?.code === 143 || status?.code === 137);
    const cancelled = signal.aborted && (signalExit || supervisedExit);
    if (!status || (status.code !== 0 && !cancelled)) throw new Error('Kimi ACP did not settle its turn');
    if (terminal) yield terminal;
  } finally {
    await child.terminate();
  }
}

export async function forkKimiAcp(runtime, hostSessionId, source, signal) {
  const child = await runtime.openProcess({ hostSessionId, planId: 'kimi-acp-fork' }, signal);
  const { records, exit } = observeProcess(child);
  try {
    await child.endInput();
    const { value } = await records.next();
    if (!(await records.next()).done || (await exit)?.code !== 0 || value?.event !== 'fork' ||
        !/^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.nativeSessionId) ||
        value.nativeSessionId === source)
      throw new Error('Kimi ACP fork did not settle');
    return value.nativeSessionId;
  } finally {
    await child.terminate();
  }
}

export async function* runKimiPrint(runtime, input, session, signal) {
  const planId = session.scopedMember ? 'kimi-print-scoped-turn' : 'kimi-print-turn';
  const child = await runtime.openProcess({ hostSessionId: input.sessionId, planId }, signal);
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
      ...(value.declaredServerNames ? { declaredServerNames: value.declaredServerNames } : {}),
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
