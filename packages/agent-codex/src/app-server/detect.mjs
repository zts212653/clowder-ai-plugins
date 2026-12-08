const unavailable = { status: 'unavailable', reason: 'codex_v2_native_version_unavailable' };

async function readBanner(stream) {
  const decoder = new TextDecoder();
  let size = 0;
  let banner = '';
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > 16 * 1024) throw new Error('Codex version banner exceeded its limit');
    banner += decoder.decode(chunk, { stream: true });
  }
  return banner + decoder.decode();
}

export async function detectAppServer({ requestId, planId }, { nativeRuntime, signal }) {
  if (!planId || !nativeRuntime?.openProcess) return unavailable;
  try {
    const child = await nativeRuntime.openProcess(
      { hostSessionId: requestId, planId }, AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    );
    try {
      await child.endInput();
      const [stdout, stderr, exits] = await Promise.all([
        readBanner(child.stdout), readBanner(child.stderr), Array.fromAsync(child.exit),
      ]);
      if (exits[0]?.code !== 0) return unavailable;
      const output = stdout + '\n' + stderr;
      const version = /^codex-cli[ \t]+(\d+\.\d+\.\d+)[ \t]*\r?$/m.exec(output)?.[1];
      if (!version) return unavailable;
      const [major, minor] = version.split('.').map(Number);
      return major > 0 || minor >= 173 ? { status: 'ready', version } : unavailable;
    } finally {
      await child.terminate();
    }
  } catch {
    signal.throwIfAborted();
    return unavailable;
  }
}
