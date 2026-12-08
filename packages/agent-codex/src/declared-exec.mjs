async function* readFrames(stdout) {
  const decoder = new TextDecoder();
  let partial = '';
  for await (const chunk of stdout) {
    const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (line.trim()) yield JSON.parse(line);
    }
  }
  const final = partial + decoder.decode();
  if (final.trim()) yield JSON.parse(final);
}

export async function* runDeclaredExec(input, runtime, signal, readOnly) {
  const process = await runtime.openProcess({
    hostSessionId: input.sessionId,
    planId: readOnly ? 'codex-exec-readonly' : 'codex-exec',
  }, signal);
  const drain = (async () => { for await (const _chunk of process.stderr) { /* The gatekeeper owns diagnostics. */ } })();
  void drain.catch(() => undefined);
  let retired = false;
  try {
    const rows = readFrames(process.stdout);
    const { value: prepared } = await rows.next();
    if (prepared?.kind !== 'prepared') throw new Error('Codex launch instructions were unavailable');
    await runtime.recordPreparedInput({
      nativeInstructions: prepared.instructions,
      declaredServerNames: prepared.declaredServerNames,
    }, signal);
    await process.writeFrozenInput();
    await process.endInput();
    let completed = false;
    for await (const frame of rows) {
      if (frame.kind === 'completed') completed = true;
      else yield frame;
    }
    for await (const { code } of process.exit) {
      retired = true;
      if (code === 0 && completed && !signal.aborted) {
        const append = await runtime.readSessionFileAppend?.(signal).catch(() => undefined);
        if (append) yield append;
      }
      yield { kind: 'exit', code };
    }
  } finally {
    if (!retired) await process.terminate();
    await drain.catch(() => undefined);
  }
}
