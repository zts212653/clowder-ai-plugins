/**
 * The one human line under a conversation ("what is its cat doing right now"). Composed only here;
 * the phone and the watch show the text they are given.
 *
 * Priority: the upstream `status` progress text → the tool name in plain Chinese →
 * "在回你" while text streams → "在想…" → "刚回" after done; an error shows "出错了".
 */

import type { ConversationStatus } from './protocol.js';

export const STATUS_TEXT = {
  idle: '安静',
  thinking: '在想…',
  working: '在干活',
  replying: '在回你',
  replied: '刚回',
  error: '出错了',
} as const;

/** Tool name → plain Chinese. First match wins; the table is the only copy. */
export const TOOL_TEXT: ReadonlyArray<readonly [RegExp, string]> = [
  [/search_evidence|read_memory|graph_resolve|list_recent|recall|memory/i, '在搜记忆'],
  [/^(Read|NotebookRead|read_file|view|cat_cafe_read_file_slice)$|read_file/i, '在读文件'],
  [/^(Grep|Glob|LS|search|find|list_dir|codebase_search|grep_search|file_search)$/i, '在搜代码'],
  [/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|str_replace|create_file|edit_file|write_file)$|patch|edit/i, '在改代码'],
  [/^(Bash|shell|exec|exec_command|run_terminal_cmd|local_shell|container\.exec|cat_cafe_shell_exec)$|shell|command|terminal/i, '在跑命令'],
  [/^(WebSearch|WebFetch|web_search|fetch|browser)|browser|playwright|chrome/i, '在查网页'],
  [/^(Task|Agent|spawn_agent)$|multi_mention|propose_thread/i, '在派活'],
  [/post_message|cross_post|create_rich_block/i, '在发消息'],
  [/TodoWrite|update_plan|todo/i, '在列计划'],
  [/hold_ball/i, '在等外部'],
  [/image|imagegen|generate_image/i, '在画图'],
];

export function toolText(toolName: string | undefined): string {
  if (!toolName) return STATUS_TEXT.working;
  for (const [pattern, text] of TOOL_TEXT) if (pattern.test(toolName)) return text;
  return STATUS_TEXT.working;
}

/** Upstream status text only counts this long against a newer tool name. */
const STATUS_TEXT_STICKY_MS = 3000;
const MAX_TEXT = 60;

export type ActivityPhase = 'active' | 'replied' | 'error' | 'idle';

export interface CatActivity {
  readonly phase: ActivityPhase;
  readonly step: { readonly source: 'status' | 'tool'; readonly text: string; readonly at: number } | null;
  readonly streaming: boolean;
  readonly executionId: string | null;
  readonly invocationId: string | null;
  readonly at: number;
}

export type ActivityEvent =
  | { readonly type: 'spawn'; readonly at: number; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'status'; readonly at: number; readonly text: string; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'tool_use'; readonly at: number; readonly toolName?: string; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'handoff'; readonly at: number; readonly text: string; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'text'; readonly at: number; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'done'; readonly at: number; readonly failed?: boolean }
  | { readonly type: 'error'; readonly at: number };

function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT - 1)}…` : line;
}

export function applyActivity(prev: CatActivity | undefined, event: ActivityEvent): CatActivity {
  const base: CatActivity = prev?.phase === 'active'
    ? prev
    : { phase: 'active', step: null, streaming: false, executionId: null, invocationId: null, at: event.at };
  const ids = (e: { executionId?: string | null; invocationId?: string | null }) => ({
    executionId: e.executionId ?? base.executionId,
    invocationId: e.invocationId ?? base.invocationId,
  });
  switch (event.type) {
    case 'spawn':
      return { phase: 'active', step: null, streaming: false, ...ids(event), at: event.at };
    case 'status': {
      const text = clip(event.text);
      if (!text) return { ...base, ...ids(event), at: event.at };
      return { ...base, ...ids(event), step: { source: 'status', text, at: event.at }, streaming: false, at: event.at };
    }
    case 'handoff':
      return { ...base, ...ids(event), step: { source: 'status', text: clip(event.text), at: event.at }, streaming: false, at: event.at };
    case 'tool_use': {
      const keepStatus = base.step?.source === 'status' && event.at - base.step.at < STATUS_TEXT_STICKY_MS;
      const step = keepStatus ? base.step : { source: 'tool' as const, text: toolText(event.toolName), at: event.at };
      return { ...base, ...ids(event), step, streaming: false, at: event.at };
    }
    case 'text':
      return { ...base, ...ids(event), step: null, streaming: true, at: event.at };
    case 'done':
      return { phase: event.failed ? 'error' : 'replied', step: null, streaming: false, executionId: null, invocationId: null, at: event.at };
    case 'error':
      return { phase: 'error', step: null, streaming: false, executionId: null, invocationId: null, at: event.at };
  }
}

export function composeStatus(activity: CatActivity | undefined, idleAt: number): ConversationStatus {
  if (!activity || activity.phase === 'idle') return { kind: 'idle', text: STATUS_TEXT.idle, at: activity?.at ?? idleAt };
  if (activity.phase === 'replied') return { kind: 'replied', text: STATUS_TEXT.replied, at: activity.at };
  if (activity.phase === 'error') return { kind: 'error', text: STATUS_TEXT.error, at: activity.at };
  const run = {
    ...(activity.executionId ? { executionId: activity.executionId } : {}),
    ...(activity.invocationId ? { invocationId: activity.invocationId } : {}),
  };
  if (activity.step) return { kind: 'working', text: activity.step.text, at: activity.at, ...run };
  if (activity.streaming) return { kind: 'replying', text: STATUS_TEXT.replying, at: activity.at, ...run };
  return { kind: 'thinking', text: STATUS_TEXT.thinking, at: activity.at, ...run };
}

/**
 * A conversation shows its leading cat while that cat is active; otherwise the most recently active
 * cat that is still running; otherwise the latest finished state of anyone.
 */
export function conversationStatus(
  activities: ReadonlyMap<string, CatActivity> | undefined,
  leadCatId: string | null,
  idleAt: number,
): ConversationStatus {
  if (!activities || activities.size === 0) return composeStatus(undefined, idleAt);
  const lead = leadCatId ? activities.get(leadCatId) : undefined;
  if (lead?.phase === 'active') return composeStatus(lead, idleAt);
  const all = [...activities.values()].sort((a, b) => b.at - a.at);
  const active = all.find((a) => a.phase === 'active');
  return composeStatus(active ?? all[0], idleAt);
}

export function sameStatus(a: ConversationStatus | undefined, b: ConversationStatus): boolean {
  return !!a && a.kind === b.kind && a.text === b.text && a.executionId === b.executionId && a.invocationId === b.invocationId;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** At most one emission per key per interval; the latest value wins and goes out at the window end. */
export class KeyedThrottle<T> {
  readonly #last = new Map<string, number>();
  readonly #pending = new Map<string, { value: T; handle: unknown }>();

  constructor(
    private readonly emit: (key: string, value: T) => void,
    private readonly intervalMs: number,
    private readonly clock: Clock = systemClock,
  ) {}

  push(key: string, value: T): void {
    const now = this.clock.now();
    const last = this.#last.get(key);
    const pending = this.#pending.get(key);
    if (pending) {
      pending.value = value;
      return;
    }
    if (last === undefined || now - last >= this.intervalMs) {
      this.#last.set(key, now);
      this.emit(key, value);
      return;
    }
    const entry = { value, handle: undefined as unknown };
    entry.handle = this.clock.setTimeout(() => {
      this.#pending.delete(key);
      this.#last.set(key, this.clock.now());
      this.emit(key, entry.value);
    }, this.intervalMs - (now - last));
    this.#pending.set(key, entry);
  }

  dispose(): void {
    for (const { handle } of this.#pending.values()) this.clock.clearTimeout(handle);
    this.#pending.clear();
  }
}
