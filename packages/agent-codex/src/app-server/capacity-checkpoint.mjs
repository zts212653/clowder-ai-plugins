export const capacityDelays = [1_000, 3_000, 8_000, 15_000];
const capacityError = 'Selected model is at capacity. Please try a different model.';
export const isCapacityFailure = (error) =>
  (error?.codexErrorInfo === 'serverOverloaded' && error.message === capacityError) ||
  error?.message === 'Error running remote compact task: ' + capacityError;

const exactId = (value) => typeof value === 'string' && /^[^\s\x00-\x1f]{1,512}$/u.test(value);
const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']);
const plainItems = new Set(['userMessage', 'agentMessage', 'reasoning', 'contextCompaction']);
const progressDeltas = new Set(['item/agentMessage/delta', 'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta']);
const threadEvents = new Set(['warning', 'thread/status/changed', 'thread/readState/changed']);

export function createCapacityCheckpoint(threadId) {
  const tools = new Map();
  const settledTurns = new Set();
  let planStep;
  let progress;
  let blocked = false;
  return {
    block() { blocked = true; },
    observe({ method, params }, turnId) {
      if (blocked || method === 'account/rateLimits/updated') return;
      if (params?.threadId !== threadId) { blocked = true; return; }
      if (threadEvents.has(method)) return;
      const turn = params.turn;
      const eventTurnId = method === 'turn/started' || method === 'turn/completed' ? turn?.id : params.turnId;
      if (eventTurnId !== turnId) {
        if (!settledTurns.has(eventTurnId) || method !== 'turn/completed') blocked = true;
        return;
      }
      if (method === 'turn/completed') {
        if (!Array.isArray(turn.items) || turn.items.some((item) => !plainItems.has(item?.type) &&
          (!exactId(item?.id) || tools.get(item.id)?.type !== item.type || !tools.get(item.id).completed))) blocked = true;
        settledTurns.add(turnId);
        return;
      }
      if (settledTurns.has(turnId)) { blocked = true; return; }
      if (method === 'error' || method === 'thread/tokenUsage/updated') return;
      if (method === 'turn/started' && turn.status === 'inProgress' && Array.isArray(turn.items) && !turn.items.length) return;
      if (method === 'turn/plan/updated') {
        const plan = params.plan;
        if (!Array.isArray(plan) || !plan.length || plan.length > 16 || plan.some((item) =>
          typeof item?.step !== 'string' || !item.step.trim() || !['inProgress', 'pending', 'completed'].includes(item.status))) {
          blocked = true;
          return;
        }
        const next = plan.find(item => item.status === 'inProgress') ?? plan.find(item => item.status === 'pending');
        planStep = next?.step.trim().replace(/\s+/gu, ' ').slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '');
        return;
      }
      if (progressDeltas.has(method) && exactId(params.itemId)) return;
      if (method === 'item/commandExecution/outputDelta' && tools.get(params.itemId)?.type === 'commandExecution') return;
      const item = params.item;
      if ((method !== 'item/started' && method !== 'item/completed') || !exactId(item?.id)) { blocked = true; return; }
      if (plainItems.has(item.type)) {
        if (method === 'item/completed' && item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim())
          progress = true;
        return;
      }
      if (!toolTypes.has(item.type)) { blocked = true; return; }
      const known = tools.get(item.id);
      if (method === 'item/started' && !known && tools.size < 256 && item.status === 'inProgress') {
        tools.set(item.id, { type: item.type, completed: false });
        return;
      }
      if (method === 'item/completed' && known?.type === item.type && !known.completed && item.status === 'completed' &&
          (item.type !== 'commandExecution' || item.exitCode === 0) &&
          (item.type !== 'mcpToolCall' || (!item.error && item.result?.isError !== true)) &&
          (item.type !== 'dynamicToolCall' || item.success === true)) {
        known.completed = true;
        return;
      }
      blocked = true;
    },
    instruction() {
      if (blocked || (tools.size > 0 && ((!planStep && !progress) || [...tools.values()].some(tool => !tool.completed))))
        return;
      return [
        'Continue only the interrupted turn.',
        ...(planStep ? [`Resume this recorded step: ${planStep}.`] : []),
        'Do not select other work.',
        'Verify current state before repeating any external side effect.',
        'Do not mention this recovery.',
      ].join(' ');
    },
  };
}
