import { readFileSync, statSync } from 'node:fs';

try {
  const phase = process.argv[2];
  if (phase !== 'pre' && phase !== 'post') throw new Error('invalid_phase');
  const {
    CAT_CAFE_API_URL: api,
    CAT_CAFE_INVOCATION_ID: invocationId,
    CAT_CAFE_CREDENTIAL_FILE: file,
    CLOWDER_HOOK_PRODUCT_NAME: product,
  } = process.env;
  if (!file || !invocationId || statSync(file).size > 16_384) throw new Error('credentials_unavailable');
  const credential = JSON.parse(readFileSync(file, 'utf8'));
  if (credential.invocationId !== invocationId || typeof credential.callbackToken !== 'string' ||
      !credential.callbackToken.trim()) throw new Error('credentials_unavailable');
  const origin = new URL(api);
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
    throw new Error('callback_origin_invalid');

  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 1024 * 1024) throw new Error('input_too_large');
  }
  const input = JSON.parse(raw);
  if (typeof input.session_id !== 'string' || !input.session_id || input.session_id.length > 500)
    throw new Error('session_invalid');
  const pre = phase === 'pre';
  const path = pre ? '/api/sessions/seal'
    : '/api/sessions/latest-digest?cliSessionId=' + encodeURIComponent(input.session_id);
  const response = await fetch(new URL(path, origin), {
    method: pre ? 'POST' : 'GET',
    headers: {
      'X-Invocation-Id': invocationId,
      'X-Callback-Token': credential.callbackToken,
      'X-Clowder-Compaction-Carrier': 'f296-node-v1',
      'Content-Type': 'application/json',
    },
    ...(pre && {
      body: JSON.stringify({
        cliSessionId: input.session_id,
        reason: 'claude-code-compact-' + (input.trigger === 'manual' ? 'manual' : 'auto'),
      }),
    }),
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('callback_failed');
  const result = await response.json();
  if (pre) {
    if (result.contextEpoch?.status !== 'observed') throw new Error('compaction_not_observed');
    console.log(JSON.stringify({ systemMessage: `${product} recorded this invocation context compaction.` }));
  } else {
    if (result.postCompact?.status !== 'projected' || typeof result.postCompact.contextPacket !== 'string')
      throw new Error('cold_projection_unavailable');
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: '[F296 Trusted Cold Packet]\n' + result.postCompact.contextPacket,
      },
    }));
  }
} catch {
  console.error('Compaction hook request failed');
  process.exitCode = 1;
}
