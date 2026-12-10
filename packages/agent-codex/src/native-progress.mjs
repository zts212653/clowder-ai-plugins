const completed = new Set(['completed', 'done', 'finished']);
const running = new Set(['in_progress', 'doing', 'active', 'running']);

export function projectNativeReconnect(value) {
  if (typeof value !== 'string' || !value.trimStart().startsWith('Reconnecting...')) return;
  const message = value.trim().slice(0, 8192);
  const attempt = Number(/(?:Reconnecting\.\.\.\s*|attempt\s+)(\d+)/iu.exec(message)?.[1]);
  return { type: 'reconnecting', message, ...(Number.isSafeInteger(attempt) ? { attempt } : {}) };
}

export function projectNativeReasoning(item) {
  const summary = Array.isArray(item.summary)
    ? item.summary.flatMap(part => typeof part === 'string' ? [part] : typeof part?.text === 'string' ? [part.text] : []).join('\n')
    : typeof item.text === 'string' ? item.text : item.content;
  if (typeof summary === 'string' && summary.trim()) return { type: 'thinking', text: summary.trim().slice(0, 65536) };
}

export function projectNativeTaskList(item) {
  const rows = Array.isArray(item.todo_items) ? item.todo_items : Array.isArray(item.items) ? item.items : [];
  return {
    type: 'task_progress',
    tasks: rows.slice(0, 512).map((row, index) => {
      const status = typeof row?.status === 'string' ? row.status.trim().toLowerCase() : row?.completed ? 'completed' : 'pending';
      const subject = typeof row?.content === 'string' ? row.content : typeof row?.text === 'string' ? row.text : '';
      return {
        id: typeof row?.id === 'string' && row.id.trim() ? row.id.slice(0, 512) : `task-${index}`,
        subject: subject.slice(0, 120),
        status: completed.has(status) ? 'completed' : running.has(status) ? 'in_progress' : 'pending',
      };
    }),
  };
}

export function createNativePlanProjector(invocationId) {
  let sequence = 0;
  return ({ explanation, plan }) => {
    const steps = Array.isArray(plan) ? plan : [];
    const subject = steps.map(item => typeof item === 'string' ? item : item?.step ?? item?.text ?? item?.description)
      .filter(value => typeof value === 'string' && value.trim()).join(' · ');
    const text = (typeof explanation === 'string' && explanation.trim()) || subject || '计划已更新';
    return { type: 'semantic', event: {
      v: 1, id: `plan:codex:${invocationId}:${++sequence}`, kind: 'plan', stage: 'updated', occurredAt: Date.now(),
      invocationId, text: text.slice(0, 65536), totalItems: steps.length,
      provenance: { provider: 'codex', carrier: 'app_server', nativeType: 'turn/plan/updated' },
    } };
  };
}
