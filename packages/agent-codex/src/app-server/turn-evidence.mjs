const classifiers = [
  ['upstream_policy_reject', /flagged for possible cybersecurity risk|your previous response was blocked by content safety filters/i],
  ['model_not_found', /model.*(?:not found|not supported)|unknown model/i],
  ['auth_failed', /\b401\b|unauthorized|invalid api key|authentication failed|not logged in/i],
  ['server_overloaded', /temporarily limiting requests|not your usage limit|server is (?:overloaded|busy)|selected model is at capacity\.|currently experiencing high demand|\b529\b|\boverloaded\b/i],
  ['quota_exceeded', /\b429\b|quota|rate limit|too many requests|usage limit/i],
  ['upstream_service_error', /an error occurred while processing your request\./i],
  ['network_error', /ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET|socket hang up|fetch failed|getaddrinfo|error sending request for url/i],
  ['context_window_exceeded', /context length|maximum context|context_length_exceeded|tokens? exceed|prompt too long/i],
  ['stream_disconnected', /stream disconnected before completion|codex app-server stream ended before turn completion/i],
];

function failure(details) {
  const text = [details?.message, details?.additionalDetails]
    .filter(part => typeof part === 'string').join('\n');
  const reasonCode = classifiers.find(([, pattern]) => pattern.test(text))?.[0];
  const upstreamRequestId = /\brequest ID\s+([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/i.exec(text)?.[1];
  return { ...(reasonCode && { reasonCode }), ...(upstreamRequestId && { upstreamRequestId }) };
}

export function createTurnEvidence(threadId, isNativeId) {
  let accepted, retry, servedModel, terminal;
  let completed = false;
  return {
    reset() { accepted = retry = servedModel = terminal = undefined; completed = false; },
    acknowledge(thread, turn) {
      if (thread === threadId && turn?.status === 'inProgress' && Array.isArray(turn.items) &&
          isNativeId(turn.id)) accepted = turn.id;
    },
    observe({ method, params }) {
      if (!accepted || completed || params?.threadId !== threadId) return;
      if (method === 'turn/completed' && params.turn?.id === accepted) {
        completed = true;
        if (params.turn.status === 'failed') {
          const error = params.turn.error;
          terminal = failure(error);
          if (terminal.reasonCode === 'stream_disconnected' || !error?.message ||
              error.message === 'Codex app-server request failed')
            terminal = { ...terminal, ...retry, ...(terminal.upstreamRequestId && { upstreamRequestId: terminal.upstreamRequestId }) };
        }
      } else if (params.turnId === accepted) {
        if (method === 'error') {
          const evidence = failure(params.error);
          if (evidence.reasonCode && evidence.reasonCode !== 'stream_disconnected') retry = evidence;
          else if (evidence.upstreamRequestId) retry = { ...retry, upstreamRequestId: evidence.upstreamRequestId };
        } else if (method === 'item/completed' && isNativeId(params.item?.id) &&
            (params.item.status === 'completed' || params.item.type === 'agentMessage')) retry = undefined;
      }
    },
    observeServedModel(observation) {
      if (accepted && !completed && observation.nativeSessionId === threadId) {
        const { provider, carrier, eventType, servedModel: model, servedResponseId, servedModelSource,
          upstreamTurnStateLength, upstreamSafetyBufferingFasterModel, upstreamSafetyBuffering } = observation;
        servedModel = eventType === 'response.failed' ? undefined : {
          provider, carrier, eventType, servedModel: model, servedResponseId, servedModelSource,
          upstreamTurnStateLength, upstreamSafetyBufferingFasterModel, upstreamSafetyBuffering,
        };
      }
    },
    snapshot(outcome, disconnected = false) {
      if (!accepted) return;
      if (outcome === 'completed' && completed && servedModel) return { nativeSessionId: threadId, servedModel };
      if (outcome === 'failed' && (terminal || (disconnected && !completed)))
        return { nativeSessionId: threadId, failure: terminal ?? { reasonCode: 'stream_disconnected', ...retry } };
    },
  };
}
