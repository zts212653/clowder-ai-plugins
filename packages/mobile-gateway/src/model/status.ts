/**
 * The one human line under a conversation ("what is its cat doing right now"). Composed only here.
 * Each line that is the gateway's own phrase also carries a stable `key` (the kind for STATUS_TEXT, the
 * `tool.*` key of a TOOL_TEXT row), so the phone can show it in its own language; the Chinese `text`
 * stays as the fallback and is what the watch shows. The cat's own words carry no key.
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

/** One of the gateway's own lines: its stable key and the Chinese text. */
export interface Phrase {
  readonly key: string;
  readonly text: string;
}

/** Tool name → key and plain Chinese. First match wins; the table is the only copy. */
export const TOOL_TEXT: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/search_evidence|read_memory|graph_resolve|list_recent|recall|memory/i, 'tool.memory', '在搜记忆'],
  [/^(Read|NotebookRead|read_file|view|cat_cafe_read_file_slice)$|read_file/i, 'tool.readFile', '在读文件'],
  [/^(Grep|Glob|LS|search|find|list_dir|codebase_search|grep_search|file_search)$/i, 'tool.searchCode', '在搜代码'],
  [/^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|str_replace|create_file|edit_file|write_file)$|patch|edit/i, 'tool.editCode', '在改代码'],
  [/^(Bash|shell|exec|exec_command|run_terminal_cmd|local_shell|container\.exec|cat_cafe_shell_exec)$|shell|command|terminal/i, 'tool.runCommand', '在跑命令'],
  [/^(WebSearch|WebFetch|web_search|fetch|browser)|browser|playwright|chrome/i, 'tool.web', '在查网页'],
  [/^(Task|Agent|spawn_agent)$|multi_mention|propose_thread/i, 'tool.delegate', '在派活'],
  [/post_message|cross_post|create_rich_block/i, 'tool.message', '在发消息'],
  [/TodoWrite|update_plan|todo/i, 'tool.plan', '在列计划'],
  [/hold_ball/i, 'tool.waitExternal', '在等外部'],
  [/image|imagegen|generate_image/i, 'tool.image', '在画图'],
];

/** What a tool call reads as; a tool the table does not know is plain "在干活" (key `working`). */
export function toolPhrase(toolName: string | undefined): Phrase {
  if (toolName) for (const [pattern, key, text] of TOOL_TEXT) if (pattern.test(toolName)) return { key, text };
  return { key: 'working', text: STATUS_TEXT.working };
}

/** Upstream status text only counts this long against a newer tool name. */
const STATUS_TEXT_STICKY_MS = 3000;
const MAX_TEXT = 60;

export type ActivityPhase = 'active' | 'replied' | 'error' | 'idle';

export interface CatActivity {
  readonly phase: ActivityPhase;
  /** What the cat is at: its own words (`status`, no key) or a tool call (`tool`, with the phrase key). */
  readonly step: { readonly source: 'status' | 'tool'; readonly text: string; readonly key?: string; readonly arg?: string; readonly at: number } | null;
  readonly streaming: boolean;
  readonly executionId: string | null;
  readonly invocationId: string | null;
  readonly at: number;
}

export type ActivityEvent =
  | { readonly type: 'spawn'; readonly at: number; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'status'; readonly at: number; readonly text: string; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'tool_use'; readonly at: number; readonly toolName?: string; readonly executionId?: string | null; readonly invocationId?: string | null }
  | { readonly type: 'handoff'; readonly at: number; readonly catName: string; readonly executionId?: string | null; readonly invocationId?: string | null }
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
      // The gateway's own phrase (key `handoff`, the cat's name as its value); it sticks like the cat's words.
      return {
        ...base,
        ...ids(event),
        step: { source: 'status', key: 'handoff', arg: event.catName, text: clip(`在交给${event.catName}`), at: event.at },
        streaming: false,
        at: event.at,
      };
    case 'tool_use': {
      const keepStatus = base.step?.source === 'status' && event.at - base.step.at < STATUS_TEXT_STICKY_MS;
      const step = keepStatus ? base.step : { source: 'tool' as const, ...toolPhrase(event.toolName), at: event.at };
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

/** A status in one of the gateway's own STATUS_TEXT lines: its key is its kind. */
function own(kind: keyof typeof STATUS_TEXT, at: number, run: Partial<Pick<ConversationStatus, 'executionId' | 'invocationId'>> = {}): ConversationStatus {
  return { kind, key: kind, text: STATUS_TEXT[kind], at, ...run };
}

export function composeStatus(activity: CatActivity | undefined, idleAt: number): ConversationStatus {
  if (!activity || activity.phase === 'idle') return own('idle', activity?.at ?? idleAt);
  if (activity.phase === 'replied') return own('replied', activity.at);
  if (activity.phase === 'error') return own('error', activity.at);
  const run = {
    ...(activity.executionId ? { executionId: activity.executionId } : {}),
    ...(activity.invocationId ? { invocationId: activity.invocationId } : {}),
  };
  const step = activity.step;
  if (step) return { kind: 'working', ...(step.key ? { key: step.key } : {}), ...(step.arg ? { arg: step.arg } : {}), text: step.text, at: activity.at, ...run };
  if (activity.streaming) return own('replying', activity.at, run);
  return own('thinking', activity.at, run);
}

/**
 * A conversation shows its leading cat while that cat is active; otherwise the most recently active
 * cat that is still running; otherwise the latest finished state of anyone.
 * Returns both the composed status and the catId whose activity produced it.
 */
export function conversationStatusWithCat(
  activities: ReadonlyMap<string, CatActivity> | undefined,
  leadCatId: string | null,
  idleAt: number,
): { readonly status: ConversationStatus; readonly catId: string | null } {
  if (!activities || activities.size === 0) return { status: composeStatus(undefined, idleAt), catId: null };
  const lead = leadCatId ? activities.get(leadCatId) : undefined;
  if (lead?.phase === 'active') return { status: composeStatus(lead, idleAt), catId: leadCatId };
  const entries = [...activities.entries()].sort(([, a], [, b]) => b.at - a.at);
  const active = entries.find(([, a]) => a.phase === 'active');
  const chosen = active ?? entries[0];
  return chosen ? { status: composeStatus(chosen[1], idleAt), catId: chosen[0] } : { status: composeStatus(undefined, idleAt), catId: null };
}

export function conversationStatus(
  activities: ReadonlyMap<string, CatActivity> | undefined,
  leadCatId: string | null,
  idleAt: number,
): ConversationStatus {
  return conversationStatusWithCat(activities, leadCatId, idleAt).status;
}

export function sameStatus(a: ConversationStatus | undefined, b: ConversationStatus): boolean {
  return (
    !!a &&
    a.kind === b.kind &&
    a.key === b.key &&
    a.arg === b.arg &&
    a.text === b.text &&
    a.executionId === b.executionId &&
    a.invocationId === b.invocationId &&
    (a.cat?.id ?? null) === (b.cat?.id ?? null)
  );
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

/**
 * At most one emission per key per interval; a key pushed inside the window goes out once at its end.
 * It carries no value: the emitter reads what the key stands for when it goes, so a value computed
 * earlier and overtaken meanwhile (by a change that never pushed) cannot go out late.
 */
export class KeyedThrottle {
  readonly #last = new Map<string, number>();
  readonly #pending = new Map<string, unknown>();

  constructor(
    private readonly emit: (key: string) => void,
    private readonly intervalMs: number,
    private readonly clock: Clock = systemClock,
  ) {}

  push(key: string): void {
    const now = this.clock.now();
    const last = this.#last.get(key);
    if (this.#pending.has(key)) return;
    if (last === undefined || now - last >= this.intervalMs) {
      this.#last.set(key, now);
      this.emit(key);
      return;
    }
    const handle = this.clock.setTimeout(() => {
      this.#pending.delete(key);
      this.#last.set(key, this.clock.now());
      this.emit(key);
    }, this.intervalMs - (now - last));
    this.#pending.set(key, handle);
  }

  dispose(): void {
    for (const handle of this.#pending.values()) this.clock.clearTimeout(handle);
    this.#pending.clear();
  }
}
