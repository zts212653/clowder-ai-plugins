// The process card of a cat reply (protocol v1, `Message.process` and `.../messages/:id/process`).
// All data here is made up (the repository is public).
import assert from 'node:assert/strict';
import test from 'node:test';
import { kindsLine, MAX_PROCESS_STEPS, processOf, processSteps, processViewOf, bubbleCliOf, toolKind, type UpstreamToolEvent } from '../src/model/process.ts';

const T0 = 1795959000000;
const SECRET = '{"command":"cat /demo/示例-不该出现在手机上.txt"}';

function use(n: number, toolName: string | undefined, at: number, extra: Partial<UpstreamToolEvent> = {}): UpstreamToolEvent {
  return { id: `use_${n}`, executionRef: 'inv_demo_1', type: 'tool_use', label: `opus55 → ${toolName ?? 'Bash'}`, toolName, detail: SECRET, timestamp: at, toolUseId: `call_${n}`, ...extra };
}

function result(n: number, at: number, detail: string, extra: Partial<UpstreamToolEvent> = {}): UpstreamToolEvent {
  return { id: `res_${n}`, executionRef: 'inv_demo_1', type: 'tool_result', label: 'opus55 → Bash', detail, timestamp: at, toolUseId: `call_${n}`, status: 'ok', endTimeMs: at, ...extra };
}

test('tool kinds: the household names, an MCP tool by its own name, anything else as it is', () => {
  const kind = (toolName?: string, label?: string) => toolKind({ type: 'tool_use', toolName, label });
  assert.deepEqual(
    ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Glob', 'WebFetch', 'WebSearch'].map((n) => kind(n)),
    ['运行命令', '读文件', '改文件', '改文件', '改文件', '搜索', '搜索', '查网页', '查网页'],
  );
  assert.equal(kind('mcp__cat-cafe-collab__cat_cafe_post_message'), 'cat_cafe_post_message');
  assert.equal(kind('TodoWrite'), 'TodoWrite');
  assert.equal(kind(undefined, 'opus55 → Read'), '读文件'); // older events carry only the label
  assert.equal(kind(undefined, undefined), '工具');
});

test('no earlier parts and no tool calls: no process card', () => {
  assert.equal(processOf([], undefined), null);
  assert.equal(processOf([], []), null);
  assert.equal(processOf([], [result(1, T0, 'x')]), null); // a stray result is not a call
});

test('earlier parts: one brief line each, its first non-empty line, cut at 60 characters', () => {
  const long = '这'.repeat(70);
  const p = processOf([{ text: '\n  我先读一下现状页。  \n然后再说。' }, { text: long }], [use(1, 'Read', T0), result(1, T0 + 4000, '12 行')]);
  assert.deepEqual(p, { toolCalls: 1, durationMs: 4000, brief: ['我先读一下现状页。', `${'这'.repeat(59)}…`] });
  // Earlier parts without any tool events still make a card, with no duration.
  assert.deepEqual(processOf([{ text: 'Looking first.' }], []), { toolCalls: 0, durationMs: null, brief: ['Looking first.'] });
});

test('tool calls without earlier parts: one line counting the kinds, most first, at most four then …', () => {
  const events = [
    ...[1, 2, 3, 4, 5].map((n) => use(n, 'Bash', T0 + n * 1000)),
    ...[6, 7, 8].map((n) => use(n, 'Read', T0 + n * 1000)),
    use(9, 'Edit', T0 + 9000),
    result(9, T0 + 9500, 'ok', { endTimeMs: T0 + 12000 }),
  ];
  assert.deepEqual(processOf([], events), {
    toolCalls: 9, durationMs: 11000, brief: ['运行命令 ×5 · 读文件 ×3 · 改文件 ×1'],
    briefTools: [
      { tool: '运行命令', toolCopyKey: 'replyLayersCopy.status.compact.run', count: 5 },
      { tool: '读文件', toolCopyKey: 'replyLayersCopy.status.compact.read', count: 3 },
      { tool: '改文件', toolCopyKey: 'replyLayersCopy.status.compact.edit', count: 1 },
    ],
  });
  assert.equal(processOf([{ text: '读文件 ×1' }], events)?.briefTools, undefined, 'written text is never localized');
  assert.deepEqual(processOf([], [use(1, 'mcp__demo__lookup', T0)])?.briefTools, [{ tool: 'lookup', count: 1 }]);
  const many = ['Bash', 'Read', 'Read', 'Grep', 'Grep', 'Grep', 'WebFetch', 'mcp__demo__lookup'].map((n, i) => use(i, n, T0 + i));
  assert.equal(kindsLine(many), '搜索 ×3 · 读文件 ×2 · 运行命令 ×1 · 查网页 ×1 · …');
});

test('steps: one per call in time order, results paired by call id, running until a result comes', () => {
  const events = [
    use(2, 'Read', T0 + 2000),
    use(1, 'Bash', T0 + 1000),
    result(2, T0 + 2500, '  1123 lines, 249193 bytes  '),
    use(3, 'Grep', T0 + 3000),
    result(1, T0 + 4000, 'exit 1', { status: 'error' }),
    result(99, T0 + 4100, 'an orphan result pairs with nothing'),
  ];
  const { steps, more } = processSteps(events);
  assert.equal(more, 0);
  assert.deepEqual(steps, [
    { tool: '运行命令', toolCopyKey: 'replyLayersCopy.status.compact.run', summary: 'exit 1', status: 'error', at: T0 + 1000 },
    { tool: '读文件', toolCopyKey: 'replyLayersCopy.status.compact.read', summary: '1123 lines, 249193 bytes', status: 'ok', at: T0 + 2000 },
    { tool: '搜索', toolCopyKey: 'replyLayersCopy.status.compact.search', summary: '', status: 'running', at: T0 + 3000 },
  ]);
  assert.ok(!JSON.stringify(steps).includes('不该出现'), 'call arguments never reach the phone');
});

test('steps: results without a call id take the oldest open call; summaries are cut at 120; failed counts as error', () => {
  const bare = (e: UpstreamToolEvent) => ({ ...e, toolUseId: undefined });
  const { steps } = processSteps([
    bare(use(1, 'Bash', T0)),
    bare(use(2, 'Read', T0 + 1)),
    bare(result(0, T0 + 2, 'x'.repeat(130), { status: 'failed', inputDetail: SECRET } as Partial<UpstreamToolEvent>)),
  ]);
  assert.deepEqual(steps.map((s) => [s.tool, s.status, [...s.summary].length]), [
    ['运行命令', 'error', 120],
    ['读文件', 'running', 0],
  ]);
  assert.ok(steps[0]!.summary.endsWith('…'));
});

test('steps: at most 80, more counts the rest', () => {
  const events = Array.from({ length: 85 }, (_, i) => [use(i, 'Bash', T0 + i * 10), result(i, T0 + i * 10 + 5, `done ${i}`)]).flat();
  const { steps, more } = processSteps(events);
  assert.equal(steps.length, MAX_PROCESS_STEPS);
  assert.equal(more, 5);
  assert.deepEqual([steps[0]!.summary, steps.at(-1)!.summary], ['done 0', 'done 79']);
  assert.deepEqual(processSteps(undefined), { steps: [], more: 0 });
});

test('process view: only the host value expanded is detail; brief writes collapsed', () => {
  assert.deepEqual([processViewOf('expanded'), processViewOf('collapsed'), processViewOf('global'), processViewOf(null)], ['detail', 'brief', 'brief', 'brief']);
  assert.deepEqual([bubbleCliOf('detail'), bubbleCliOf('brief')], ['expanded', 'collapsed']);
});
