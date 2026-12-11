const unavailable = { status: 'unavailable', reason: 'codex_v2_native_version_unavailable' };
const excerpt = (value) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, 200) : '';
const failed = (code, detail) => {
  const text = excerpt(detail);
  return { status: 'unavailable', reason: (text ? code + ': ' + text : code).slice(0, 256) };
};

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

export async function detectAppServer({ requestId, planId }, { nativeRuntime, signal }, minimumMinor = 173) {
  if (!planId || !nativeRuntime?.openProcess) return unavailable;
  try {
    const child = await nativeRuntime.openProcess({ hostSessionId: requestId, planId }, signal);
    const deadline = Promise.withResolvers();
    const timer = setTimeout(() => deadline.resolve(undefined), 8_000).unref();
    try {
      await child.endInput();
      const output = await Promise.race([
        Promise.all([readBanner(child.stdout), readBanner(child.stderr), Array.fromAsync(child.exit)]),
        deadline.promise,
      ]);
      if (!output) return unavailable;
      const [stdout, stderr, exits] = output;
      if (exits[0]?.code !== 0) return failed('codex_v2_native_version_probe_failed', stderr);
      const version = /^codex-cli[ \t]+(\d+\.\d+\.\d+)[ \t]*\r?$/m.exec(stdout + '\n' + stderr)?.[1];
      if (!version) return unavailable;
      const [major, minor] = version.split('.').map(Number);
      return major > 0 || minor >= minimumMinor ? { status: 'ready', version } : unavailable;
    } finally {
      clearTimeout(timer);
      await child.terminate();
    }
  } catch (error) {
    signal.throwIfAborted();
    return failed('codex_v2_native_spawn_failed', [error?.code, error?.message].filter((part) => typeof part === 'string').join(': '));
  }
}
