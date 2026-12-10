const serverName = 'cua_repl';
const bundledPlugin = 'unified-computer-use@openai-bundled';
const capabilityMarker = 'mcp_tool_call';
const source = 'cat-cafe-capability-lifecycle';
const exactId = value => typeof value === 'string' && /^[^\s\x00-\x1f]{1,512}$/u.test(value);

function declined(reasonCode, capabilityId) {
  return { action: 'decline', content: null, _meta: { source, reasonCode, ...(capabilityId ? { capabilityId } : {}) } };
}

function accepted(origin, capabilityId) {
  return {
    action: 'accept', content: { source: origin, scope: 'session' },
    _meta: { source, persist: 'session', ...(capabilityId ? { capabilityId } : {}) },
  };
}

/** Capability approval belongs to a unique live item and a matched review on this wire. */
export function createCodexCapabilityConsent(threadId) {
  const calls = new Map();
  const reviews = new Map();
  let turnId;
  let closed = false;
  return {
    bind(id) { turnId = id; },
    observe({ method, params }) {
      if (closed || !turnId || params?.threadId !== threadId) return;
      if (method === 'turn/completed' && params.turn?.id === turnId) {
        closed = true;
        calls.clear();
        reviews.clear();
        return;
      }
      if (params.turnId !== turnId) return;
      if (method === 'item/started' || method === 'item/completed') {
        const item = params.item;
        if (!exactId(item?.id)) return;
        const active = method === 'item/started' && !calls.has(item.id) &&
          item.type === 'mcpToolCall' && item.status === 'inProgress' && item.server === serverName &&
          item.pluginId === bundledPlugin && exactId(item.tool);
        // Completion, reuse and an incompatible first item poison this native ID.
        calls.set(item.id, active ? { tool: item.tool, review: undefined, approved: false } : null);
        return;
      }
      if (method !== 'item/autoApprovalReview/started' && method !== 'item/autoApprovalReview/completed') return;
      const callId = exactId(params.targetItemId) ? params.targetItemId : undefined;
      const call = calls.get(callId);
      if (call) call.approved = false;
      const reviewId = params.reviewId;
      if (!exactId(reviewId)) {
        if (callId) calls.set(callId, null);
        return;
      }
      const prior = reviews.get(reviewId);
      const starting = method === 'item/autoApprovalReview/started';
      const matched = call && params.action?.type === 'mcpToolCall' &&
        params.action.server === serverName && params.action.toolName === call.tool;
      if (starting && !prior) {
        reviews.set(reviewId, { callId, completed: false });
        if (call) call.review = matched && params.review?.status === 'inProgress' ? reviewId : undefined;
        return;
      }
      if (!starting && prior && !prior.completed && callId && prior.callId === callId && call?.review === reviewId) {
        prior.completed = true;
        call.review = undefined;
        call.approved = matched && params.review?.status === 'approved';
        return;
      }
      if (prior?.callId) calls.set(prior.callId, null);
      if (callId) calls.set(callId, null);
      reviews.set(reviewId, { callId: prior?.callId ?? callId, completed: true });
    },
    resolve(params, inventory) {
      const meta = params?._meta;
      if (meta?.codex_approval_kind !== capabilityMarker) return;
      if (params.mode !== 'form' || typeof params.message !== 'string' || !params.message.trim() || !exactId(params.serverName) ||
          !exactId(meta.connector_id) || !exactId(meta.tool_name) || !exactId(meta.tool_params?.app) ||
          (meta.callId !== undefined && !exactId(meta.callId)))
        return declined('capability_provenance_invalid');
      if (params.serverName !== serverName || meta.connector_id !== 'computer-use')
        return declined('capability_unsupported');
      if (closed || !turnId || params.threadId !== threadId || params.turnId !== turnId)
        return declined('capability_unavailable');
      if (meta.tool_params.app === 'dev.pencil.desktop')
        return inventory?.has('pencil') ? accepted('computer-use-persisted-state', 'pencil')
          : declined('capability_unavailable', 'pencil');
      if (!meta.callId) return declined('capability_provenance_invalid');
      const call = calls.get(meta.callId);
      return call?.approved && inventory?.get(serverName)?.has(call.tool) ? accepted('provider-auto-review')
        : declined('capability_unavailable');
    },
    close() {
      closed = true;
      calls.clear();
      reviews.clear();
    },
  };
}
