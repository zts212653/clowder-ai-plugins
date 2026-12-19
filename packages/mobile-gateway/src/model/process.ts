/**
 * The process card of a cat reply (protocol v1, `Message.process` and `GET .../messages/:id/process`):
 * what the cat did on the way, from its earlier parts and the host's `toolEvents`.
 *
 * Host tool events (cat-cafe `StoredToolEvent`): `tool_use` carries the call's arguments in `detail`
 * (can be huge, and may hold file contents or commands: never sent to the phone); `tool_result` carries
 * a short result summary in `detail`, and may repeat the finalized arguments in `inputDetail` (never sent
 * either). A result is paired with its call by `[executionRef, toolUseId]`, and a result without a
 * `toolUseId` takes the oldest call still open, as the host's own projection does
 * (packages/shared/src/schemas/message-bundle-cli-tool-projection.ts at 7b7d2eb5ce).
 */

import type { MessageProcess, ProcessStep, ProcessView } from './protocol.js';

export interface UpstreamToolEvent {
  readonly id?: unknown;
  readonly executionRef?: unknown;
  readonly type?: unknown;
  readonly label?: unknown;
  readonly toolName?: unknown;
  readonly detail?: unknown;
  readonly timestamp?: unknown;
  readonly toolUseId?: unknown;
  readonly status?: unknown;
  readonly endTimeMs?: unknown;
}

export const MAX_PROCESS_STEPS = 80;
const BRIEF_LINE_CHARS = 60;
const STEP_SUMMARY_CHARS = 120;
const BRIEF_KINDS = 4;

// Keep the protocol-v1 label for older readers. Only gateway-generated labels have a copy key.
const KIND_NAMES = {
  run: '运行命令', read: '读文件', edit: '改文件', search: '搜索', web: '查网页',
} as const;
const KINDS = new Map<string, keyof typeof KIND_NAMES>([
  ['Bash', 'run'], ['Read', 'read'], ['Edit', 'edit'], ['Write', 'edit'], ['MultiEdit', 'edit'],
  ['Grep', 'search'], ['Glob', 'search'], ['WebFetch', 'web'], ['WebSearch', 'web'],
]);

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Cut to `max` characters (code points), the last one being 「…」 when cut. */
function cut(value: string, max: number): string {
  const chars = [...value];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : value;
}

/** The tool's own name: `toolName`, else the label after its 「<cat> → 」 prefix. */
function toolNameOf(event: UpstreamToolEvent): string {
  const name = text(event.toolName).trim();
  if (name) return name;
  const label = text(event.label);
  const arrow = label.indexOf(' → ');
  return (arrow >= 0 ? label.slice(arrow + 3) : label).trim();
}

/** What kind of step a call is, in the words the phone shows (「运行命令」, 「读文件」, an MCP tool's own name…). */
function toolLabel(event: UpstreamToolEvent): Pick<ProcessStep, 'tool' | 'toolCopyKey'> {
  const name = toolNameOf(event);
  if (!name || name === 'unknown') return { tool: '工具', toolCopyKey: 'trajectoryCopy.tool' };
  const kind = KINDS.get(name);
  if (kind) return { tool: KIND_NAMES[kind], toolCopyKey: 'replyLayersCopy.status.compact.' + kind };
  const mcp = /^mcp__.+?__(.+)$/.exec(name);
  return { tool: mcp?.[1] ?? name };
}

export function toolKind(event: UpstreamToolEvent): string {
  return toolLabel(event).tool;
}

const isUse = (e: UpstreamToolEvent) => e.type === 'tool_use';

/** `null` when the reply had no earlier parts and no tool calls. */
export function processOf(earlier: ReadonlyArray<{ readonly text: string }>, events: readonly UpstreamToolEvent[] | undefined): MessageProcess | null {
  const list = (Array.isArray(events) ? events : []).filter((e): e is UpstreamToolEvent => !!e && typeof e === 'object');
  const uses = list.filter(isUse);
  if (!earlier.length && !uses.length) return null;
  const starts = list.map((e) => num(e.timestamp)).filter((t): t is number => t !== null);
  const ends = list.flatMap((e) => [num(e.endTimeMs), num(e.timestamp)]).filter((t): t is number => t !== null);
  const durationMs = starts.length ? Math.max(...ends) - Math.min(...starts) : null;
  if (earlier.length) {
    const brief = earlier.map((e) => cut(e.text.split('\n').find((l) => l.trim())?.trim() ?? '', BRIEF_LINE_CHARS));
    return { toolCalls: uses.length, durationMs, brief };
  }
  return { toolCalls: uses.length, durationMs, ...toolSummary(uses) };
}

/** Kinds by count, first seen first among equals. Both readers see the same four entries. */
function toolSummary(uses: readonly UpstreamToolEvent[]) {
  const counts = new Map<string, { tool: string; toolCopyKey?: string; count: number }>();
  for (const use of uses) {
    const label = toolLabel(use);
    const key = label.toolCopyKey ?? 'raw:' + label.tool;
    const current = counts.get(key);
    if (current) current.count++;
    else counts.set(key, { ...label, count: 1 });
  }
  const ordered = [...counts.values()].sort((a, b) => b.count - a.count);
  const briefTools = ordered.slice(0, BRIEF_KINDS);
  const parts = briefTools.map(({ tool, count }) => tool + ' ×' + count);
  if (ordered.length > BRIEF_KINDS) parts.push('…');
  return { brief: [parts.join(' · ')], briefTools };
}

export function kindsLine(uses: readonly UpstreamToolEvent[]): string {
  return toolSummary(uses).brief[0]!;
}

const callKey = (e: UpstreamToolEvent): string | null => (typeof e.toolUseId === 'string' && e.toolUseId ? JSON.stringify([text(e.executionRef), e.toolUseId]) : null);

const FAILED = new Set(['error', 'failed']);

/** One step per call in time order, each with its paired result; at most 80, `more` counts the rest. */
export function processSteps(events: readonly UpstreamToolEvent[] | undefined): { steps: ProcessStep[]; more: number } {
  const list = (Array.isArray(events) ? events : []).filter((e): e is UpstreamToolEvent => !!e && typeof e === 'object');
  const calls: Array<{ use: UpstreamToolEvent; result: UpstreamToolEvent | null }> = [];
  const byKey = new Map<string, (typeof calls)[number]>();
  const open: Array<(typeof calls)[number]> = [];
  for (const event of list) {
    const key = callKey(event);
    if (isUse(event)) {
      const call = { use: event, result: null };
      calls.push(call);
      open.push(call);
      if (key) byKey.set(key, call);
    } else if (event.type === 'tool_result') {
      // A keyed result whose call is unknown pairs with nothing (the host does the same).
      const call = key ? byKey.get(key) : open.find((c) => !c.result);
      if (!call || call.result) continue;
      call.result = event;
      if (key) byKey.delete(key);
      open.splice(open.indexOf(call), 1);
    }
  }
  const at = (c: (typeof calls)[number]) => num(c.use.timestamp) ?? 0;
  const ordered = calls.map((c, i) => [c, i] as const).sort((a, b) => at(a[0]) - at(b[0]) || a[1] - b[1]).map(([c]) => c);
  const steps = ordered.slice(0, MAX_PROCESS_STEPS).map(({ use, result }): ProcessStep => ({
    ...toolLabel(use),
    summary: result ? cut(text(result.detail).trim(), STEP_SUMMARY_CHARS) : '',
    status: !result ? 'running' : FAILED.has(text(result.status).toLowerCase()) ? 'error' : 'ok',
    at: at({ use, result }),
  }));
  return { steps, more: Math.max(0, ordered.length - MAX_PROCESS_STEPS) };
}

/** The host keeps the choice per thread as `bubbleCli`; only `expanded` is detail (unset/`global` is brief here). */
export function processViewOf(bubbleCli: string | null | undefined): ProcessView {
  return bubbleCli === 'expanded' ? 'detail' : 'brief';
}

export function bubbleCliOf(view: ProcessView): 'collapsed' | 'expanded' {
  return view === 'detail' ? 'expanded' : 'collapsed';
}
