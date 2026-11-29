/**
 * Split a cat reply into its earlier parts and its final part, exactly as the Cat Café web does
 * with the "收进执行记录" setting (record mode). Ported from the host at revision 04099914:
 *   packages/shared/src/message-output-layout.ts            (readMessageOutputLayout: wire guard)
 *   packages/web/src/components/reply-layers/reply-output.ts (projectReplyOutput: proof + projection)
 *   packages/web/src/components/reply-layers/use-reply-output.ts (UTF-8 SHA-256 of the body)
 *
 * The web only moves words out of a reply when the stored `extra.outputLayout` proves the whole
 * body: owner thread/cat/turn match, length and SHA-256 match, every run sits where it says with
 * only its newline glue before it, and every tool in the order is one of the message's own tools.
 * Anything else (old replies without a layout, unfinished or failed turns, callbacks, explicit
 * posts, changed bodies) keeps the full text with no earlier parts. Cats that mark their own
 * phases (native `commentary` / `final` channels) are split by that marking whatever the setting;
 * the setting only decides the `successful_turn_last_tool` boundary for cats that do not.
 */

import { createHash } from 'node:crypto';

const MAX_RUNS = 128; // MAX_MESSAGE_OUTPUT_RUNS at 04099914
const MAX_REFS = 512; // MAX_MESSAGE_OUTPUT_REFS at 04099914

export interface SplitInput {
  readonly type?: string;
  readonly catId?: string | null;
  readonly origin?: string;
  readonly content?: string;
  readonly contentBlocks?: readonly unknown[];
  readonly toolEvents?: ReadonlyArray<{ readonly id?: unknown; readonly executionRef?: unknown }>;
  readonly lifecycle?: { readonly kind?: string; readonly status?: string; readonly invocationId?: string };
  readonly isDraft?: boolean;
  readonly isStreaming?: boolean;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface ReplySplit {
  /** The final part (answers and the host signature tail), in body order. */
  readonly text: string;
  /** Earlier text parts, in body order (tools are not listed). */
  readonly earlier: ReadonlyArray<{ readonly text: string }>;
}

type Channel = 'commentary' | 'final';
interface Run {
  id: string;
  channel: Channel;
  start: number;
  end: number;
  gluePrefixLength: 0 | 1 | 2;
}
type Ref = { kind: 'run'; runId: string } | { kind: 'tool'; toolEventId: string; executionRef: string };
interface HostTail {
  start: number;
  end: number;
  gluePrefixLength: 2;
}
interface Layout {
  owner: { threadId: string; catId: string; turnInvocationId: string };
  contentRevision: { length: number; sha256: string };
  basis?: 'successful_turn_last_tool';
  runs: Run[];
  order: Ref[];
  hostTail?: HostTail;
}

// ── wire guard (readMessageOutputLayout) ─────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o: Obj, allowed: readonly string[]) => Object.keys(o).every((k) => allowed.includes(k));
const isId = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 256 && v.trim() === v;
const isInt = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;

function readIdentity(v: unknown): boolean {
  return isObj(v) && onlyKeys(v, ['provider', 'runtimeSessionId', 'turnId', 'nativeId']) && ['provider', 'runtimeSessionId', 'turnId', 'nativeId'].every((k) => isId(v[k]));
}

function readRun(v: unknown, boundary: boolean): Run | undefined {
  const keys = ['id', 'channel', 'start', 'end', 'gluePrefixLength', ...(boundary ? [] : ['identity', 'complete'])];
  if (!isObj(v) || !onlyKeys(v, keys)) return undefined;
  if (!isId(v.id) || (v.channel !== 'commentary' && v.channel !== 'final') || !isInt(v.start, 0) || !isInt(v.end, 1)) return undefined;
  if (v.gluePrefixLength !== 0 && v.gluePrefixLength !== 1 && v.gluePrefixLength !== 2) return undefined;
  if (!boundary && (!readIdentity(v.identity) || v.complete !== true)) return undefined;
  return { id: v.id, channel: v.channel, start: v.start, end: v.end, gluePrefixLength: v.gluePrefixLength };
}

function readRef(v: unknown): Ref | undefined {
  if (!isObj(v)) return undefined;
  if (v.kind === 'run' && onlyKeys(v, ['kind', 'runId']) && isId(v.runId)) return { kind: 'run', runId: v.runId };
  if (v.kind === 'tool' && onlyKeys(v, ['kind', 'toolEventId', 'executionRef']) && isId(v.toolEventId) && isId(v.executionRef))
    return { kind: 'tool', toolEventId: v.toolEventId, executionRef: v.executionRef };
  return undefined;
}

function readHostTail(v: unknown): HostTail | undefined {
  if (!isObj(v) || !onlyKeys(v, ['kind', 'producer', 'basis', 'start', 'end', 'gluePrefixLength'])) return undefined;
  if (v.kind !== 'cat_signature' || v.producer !== 'codex_stream_finalizer') return undefined;
  if (v.basis !== 'runtime_canonical' && v.basis !== 'provider_observed_fallback') return undefined;
  if (!isInt(v.start, 0) || !isInt(v.end, 1) || v.gluePrefixLength !== 2) return undefined;
  return { start: v.start, end: v.end, gluePrefixLength: 2 };
}

function completeRanges(runs: readonly Run[], length: number, tail?: HostTail): boolean {
  let cursor = 0;
  const ids = new Set<string>();
  for (const entry of runs) {
    if (entry.start !== cursor || entry.end <= entry.start || entry.gluePrefixLength > entry.end - entry.start || ids.has(entry.id)) return false;
    ids.add(entry.id);
    cursor = entry.end;
  }
  if (tail) return cursor === tail.start && tail.end === length && tail.end - tail.start > 2 && runs.at(-1)?.channel === 'final';
  return cursor === length && runs.some((entry) => entry.channel === 'final');
}

function completeOrder(layout: Layout): boolean {
  let cursor = 0;
  const tools = new Set<string>();
  for (const entry of layout.order) {
    if (entry.kind === 'run') {
      if (entry.runId !== layout.runs[cursor]?.id) return false;
      cursor += 1;
    } else {
      if (tools.has(entry.toolEventId)) return false;
      tools.add(entry.toolEventId);
    }
  }
  return cursor === layout.runs.length;
}

function validBoundary(layout: Layout): boolean {
  if (layout.basis !== 'successful_turn_last_tool') return true;
  let lastTool = -1;
  layout.order.forEach((entry, index) => {
    if (entry.kind === 'tool') lastTool = index;
  });
  if (lastTool < 0) return false;
  const byId = new Map(layout.runs.map((entry) => [entry.id, entry]));
  return layout.order.every((entry, index) => entry.kind === 'tool' || byId.get(entry.runId)?.channel === (index > lastTool ? 'final' : 'commentary'));
}

/** Structural guard for `extra.outputLayout`; only `available` layouts are returned. */
export function readOutputLayout(value: unknown): Layout | undefined {
  if (!isObj(value) || value.v !== 1 || value.status !== 'available') return undefined;
  const boundary = value.basis !== undefined;
  if (boundary && value.basis !== 'successful_turn_last_tool') return undefined;
  const keys = ['v', 'owner', 'contentRevision', 'status', 'runs', 'order', ...(boundary ? ['basis'] : ['hostTail'])];
  if (!onlyKeys(value, keys)) return undefined;
  const owner = value.owner;
  const revision = value.contentRevision;
  if (!isObj(owner) || !onlyKeys(owner, ['threadId', 'catId', 'turnInvocationId']) || !isId(owner.threadId) || !isId(owner.catId) || !isId(owner.turnInvocationId)) return undefined;
  if (!isObj(revision) || !onlyKeys(revision, ['length', 'sha256']) || !isInt(revision.length, 0) || typeof revision.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(revision.sha256))
    return undefined;
  if (!Array.isArray(value.runs) || value.runs.length < 1 || value.runs.length > MAX_RUNS) return undefined;
  if (!Array.isArray(value.order) || value.order.length < 1 || value.order.length > MAX_REFS) return undefined;
  const runs = value.runs.map((r) => readRun(r, boundary));
  const order = value.order.map(readRef);
  if (runs.some((r) => !r) || order.some((r) => !r)) return undefined;
  let hostTail: HostTail | undefined;
  if (value.hostTail !== undefined) {
    hostTail = readHostTail(value.hostTail);
    if (!hostTail) return undefined;
  }
  const layout: Layout = {
    owner: { threadId: owner.threadId, catId: owner.catId, turnInvocationId: owner.turnInvocationId },
    contentRevision: { length: revision.length, sha256: revision.sha256 },
    ...(boundary ? { basis: 'successful_turn_last_tool' as const } : {}),
    runs: runs as Run[],
    order: order as Ref[],
    ...(hostTail ? { hostTail } : {}),
  };
  if (!completeRanges(layout.runs, layout.contentRevision.length, layout.hostTail) || !completeOrder(layout) || !validBoundary(layout)) return undefined;
  return layout;
}

// ── projection (projectReplyOutput, record mode) ─────────────────────────────

interface TextRun {
  id: string;
  text: string;
  start: number;
  end: number;
}

function visibleInvocation(m: SplitInput): unknown {
  const stream = m.extra?.stream as { turnInvocationId?: unknown; invocationId?: unknown } | undefined;
  return m.lifecycle?.kind === 'response' ? m.lifecycle.invocationId : (stream?.turnInvocationId ?? stream?.invocationId);
}

function eligibleLayout(m: SplitInput, threadId: string): Layout | undefined {
  const layout = readOutputLayout(m.extra?.outputLayout);
  if (m.type !== 'assistant' || m.origin !== 'stream' || m.extra?.isExplicitPost || m.contentBlocks?.length || !layout) return undefined;
  const streaming = m.isStreaming === true || m.isDraft === true;
  // The phone always shows the record ("收进执行记录") choice; the boundary still needs a finished, successful turn.
  if (layout.basis === 'successful_turn_last_tool' && (streaming || (m.lifecycle?.kind === 'response' && m.lifecycle.status !== 'completed')))
    return undefined;
  const content = m.content ?? '';
  if (
    layout.owner.threadId !== threadId ||
    layout.owner.catId !== m.catId ||
    layout.owner.turnInvocationId !== visibleInvocation(m) ||
    layout.contentRevision.length !== content.length
  )
    return undefined;
  return layout;
}

function validTools(m: SplitInput, refs: ReadonlyArray<Extract<Ref, { kind: 'tool' }>>): boolean {
  const tools = m.toolEvents ?? [];
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  if (byId.size !== tools.length || refs.length !== tools.length) return false;
  const auxiliary = (m.extra?.auxiliaryTurnExecutions as ReadonlyArray<{ invocationId?: unknown }> | undefined) ?? [];
  const executions = new Set([visibleInvocation(m), ...auxiliary.map((event) => event.invocationId)]);
  return refs.every((ref) => {
    const tool = byId.get(ref.toolEventId);
    return tool?.executionRef === ref.executionRef && executions.has(ref.executionRef);
  });
}

function textRun(content: string, run: Run): TextRun | undefined {
  const start = run.start + run.gluePrefixLength;
  if (content.slice(run.start, start) !== '\n'.repeat(run.gluePrefixLength)) return undefined;
  return { id: run.id, text: content.slice(start, run.end), start, end: run.end };
}

function joinAnswers(content: string, answers: readonly TextRun[]): string {
  let text = '';
  answers.forEach((answer, i) => {
    if (i > 0) {
      const between = content.slice(answers[i - 1]!.end, answer.start);
      text += /^\n{1,2}$/.test(between) ? between : '\n\n';
    }
    text += answer.text;
  });
  return text;
}

export function splitReply(m: SplitInput, threadId: string): ReplySplit | null {
  const layout = eligibleLayout(m, threadId);
  if (!layout) return null;
  const content = m.content ?? '';
  if (!validTools(m, layout.order.filter((ref): ref is Extract<Ref, { kind: 'tool' }> => ref.kind === 'tool'))) return null;
  const runs = new Map<string, TextRun>();
  for (const run of layout.runs) {
    const text = textRun(content, run);
    if (!text) return null;
    runs.set(run.id, text);
  }
  const finals = new Set(layout.runs.filter((run) => run.channel === 'final').map((run) => run.id));
  const answers: TextRun[] = [];
  const earlier: TextRun[] = [];
  for (const ref of layout.order) {
    if (ref.kind === 'tool') continue;
    const text = runs.get(ref.runId);
    if (!text) return null;
    if (finals.has(text.id)) answers.push(text);
    else if (text.text.trim()) earlier.push(text);
  }
  if (layout.hostTail) {
    const tail = layout.hostTail;
    const start = tail.start + tail.gluePrefixLength;
    if (content.slice(tail.start, start) !== '\n\n') return null;
    const id = `host-tail:${tail.start}:${tail.end}`;
    if (layout.runs.some((run) => run.id === id)) return null;
    answers.push({ id, text: content.slice(start, tail.end), start, end: tail.end });
  }
  // Last, as in the web: the digest is only computed for a layout every other check admits.
  if (createHash('sha256').update(content, 'utf8').digest('hex') !== layout.contentRevision.sha256) return null;
  return { text: joinAnswers(content, answers), earlier: earlier.map((e) => ({ text: e.text })) };
}
