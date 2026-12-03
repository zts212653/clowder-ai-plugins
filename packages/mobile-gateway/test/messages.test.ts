import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { blocksOf, mapBlock } from '../src/model/blocks.ts';
import { classifyMessage, cursorFor, mapMessage, type UpstreamMessage } from '../src/model/messages.ts';
import { fixture } from './helpers.ts';

// All data here is made up (the repository is public).
const MAIN = 'thread_demo_main';
const cats = (catId: string) =>
  catId === 'opus55' ? { name: '宪宪', model: 'Opus 5.5' } : { name: catId === 'demo-cat' ? '示例猫' : catId, model: null };

const cat = (over: Partial<UpstreamMessage> = {}): UpstreamMessage => ({
  id: 'msg_demo_0203',
  type: 'assistant',
  from: { kind: 'agent', catId: 'opus55' },
  catId: 'opus55',
  content: '目标是单卡 18 ms 以内，现在 18.8 ms，还差一点。',
  timestamp: 1795959900000,
  ...over,
});

const owner = (over: Partial<UpstreamMessage> = {}): UpstreamMessage => ({
  id: 'msg_demo_0202',
  type: 'user',
  from: { kind: 'user', userId: 'default-user' },
  catId: null,
  content: '推理优化那件事现在怎么样了',
  timestamp: 1795959800000,
  clientMessageId: '6F1C2B9E-2D4A-4C1B-9E0A-1B2C3D4E5F60',
  ...over,
});

interface Tools {
  /** Tool calls, shared out after the earlier parts (the last earlier part takes the remainder). */
  readonly calls: number;
  /** From the first call to the end of the last result. */
  readonly spanMs: number;
  readonly startAt: number;
}

const TOOL_NAMES = ['Read', 'Bash', 'Grep'];

/**
 * A finished stream reply from a cat that does not mark its phases: the host stored an output
 * layout whose last-tool boundary separates the earlier parts from the final one. Every call is a
 * `tool_use` and its `tool_result`, both referenced by the layout as the host does.
 */
function streamed(
  turn: string,
  earlier: readonly string[],
  final: string,
  extra: Record<string, unknown> = {},
  tools: Tools = { calls: earlier.length, spanMs: 1000 * earlier.length, startAt: 1795950000000 },
): Partial<UpstreamMessage> {
  const parts = [...earlier, final];
  const content = parts.join('\n\n');
  const runs: Record<string, unknown>[] = [];
  const order: Record<string, unknown>[] = [];
  const toolEvents: Record<string, unknown>[] = [];
  const step = Math.floor(tools.spanMs / Math.max(1, tools.calls));
  let cursor = 0;
  let call = 0;
  parts.forEach((part, i) => {
    const glue = i === 0 ? 0 : 2;
    const id = `run_${i}`;
    runs.push({ id, channel: i === parts.length - 1 ? 'final' : 'commentary', start: cursor, end: cursor + glue + part.length, gluePrefixLength: glue });
    cursor += glue + part.length;
    order.push({ kind: 'run', runId: id });
    if (i >= earlier.length) return;
    const share = i === earlier.length - 1 ? tools.calls - call : Math.floor(tools.calls / earlier.length);
    for (let k = 0; k < share; k++, call++) {
      const name = TOOL_NAMES[call % TOOL_NAMES.length]!;
      const at = tools.startAt + call * step;
      const end = call === tools.calls - 1 ? tools.startAt + tools.spanMs : at + 500;
      const use = { id: `tool_${call}_use`, executionRef: turn, type: 'tool_use', label: `opus55 → ${name}`, toolName: name, detail: '{"file_path":"/demo/示例.md"}', timestamp: at, toolUseId: `call_${call}` };
      const result = { id: `tool_${call}_result`, executionRef: turn, type: 'tool_result', label: `opus55 → ${name}`, detail: '示例：12 行', timestamp: end, toolUseId: `call_${call}`, status: 'ok', endTimeMs: end };
      toolEvents.push(use, result);
      order.push({ kind: 'tool', toolEventId: use.id, executionRef: turn }, { kind: 'tool', toolEventId: result.id, executionRef: turn });
    }
  });
  return {
    origin: 'stream',
    content,
    toolEvents,
    lifecycle: { kind: 'response', status: 'completed', invocationId: turn },
    extra: {
      ...extra,
      stream: { invocationId: `exec_${turn}`, turnInvocationId: turn },
      outputLayout: {
        v: 1,
        status: 'available',
        basis: 'successful_turn_last_tool',
        owner: { threadId: MAIN, catId: 'opus55', turnInvocationId: turn },
        contentRevision: { length: content.length, sha256: createHash('sha256').update(content).digest('hex') },
        runs,
        order,
      },
    },
  };
}

const awayCard = {
  id: 'b1',
  v: 1,
  kind: 'card',
  title: '你不在时',
  tone: 'info',
  bodyMarkdown:
    '- 手机 App 第一版：网关插件做好了，App 在写。[看「总」那条](/thread/thread_demo_main?message=msg_demo_0150)\n- 示例推理优化：A 队在跑，B 队待命。[这件事的 4 条线](/group/group:demo_inference)\n- 我定了一件小事：对照表先按旧口径出，要撤回一句「换新口径」就行。',
  fields: [{ label: '等你', value: '1 件' }],
  links: [{ label: '等你的那件', threadId: 'thread_demo_launch_check', messageId: 'msg_demo_0042' }],
};

const progressCard = {
  id: 'b1',
  v: 1,
  kind: 'card',
  title: '示例推理优化',
  tone: 'info',
  bodyMarkdown: 'A 队在跑新的对照，预计半小时出数。',
  fields: [
    { label: '目标', value: '≤ 18 ms' },
    { label: '现在', value: '18.8 ms' },
  ],
  links: [
    { label: 'A 队', threadId: 'thread_demo_team_a' },
    { label: '全部 4 条线', groupId: 'demo_inference' },
  ],
};

/** Upstream messages (output layouts, cards in `extra.rich`, a reply preview) for the three fixture messages. */
function upstreamConversation(): UpstreamMessage[] {
  return [
    cat({
      id: 'msg_demo_0201',
      timestamp: 1795959000000,
      ...streamed(
        'inv_demo_0201',
        ['我先读一下这几条线的现状页。', '读完了，手机线和推理优化线都有新进展。'],
        '你不在的这 3 小时，家里有三件事：',
        { rich: { v: 1, blocks: [awayCard] } },
        { calls: 6, spanMs: 95000, startAt: 1795958900000 },
      ),
    }),
    owner(),
    cat({
      replyTo: 'msg_demo_0202',
      replyPreview: { content: '推理优化那件事现在怎么样了' },
      ...streamed(
        'inv_demo_0203',
        ['我去推理优化那条线看一下最新的对照。'],
        '目标是单卡 18 ms 以内，现在 18.8 ms，还差一点。',
        { rich: { v: 1, blocks: [progressCard] } },
        { calls: 4, spanMs: 42000, startAt: 1795959850000 },
      ),
    }),
  ];
}

test('owner and cat messages, with earlier parts, cards, a reply quote, bubbles and the process card, map to the conversation fixture exactly', () => {
  // The protocol says the gateway sends every clientId in lowercase; the fixture still shows the
  // id as the iOS app generates it (uppercase), so compare against its lowercase form.
  const expected = fixture('conversation.json').messages.map((m: any) => ({ ...m, clientId: m.clientId === null ? null : m.clientId.toLowerCase() }));
  const mapped = upstreamConversation().map((m) => mapMessage(m, MAIN, cats));
  assert.deepEqual(mapped, expected);
});

test('a clientId stored in any case reaches the phone in lowercase', () => {
  assert.equal(mapMessage(owner({ clientMessageId: 'ABCDEF01-2345-4678-9ABC-DEF012345678' }), MAIN, cats)?.clientId, 'abcdef01-2345-4678-9abc-def012345678');
  assert.equal(mapMessage(owner({ clientMessageId: undefined }), MAIN, cats)?.clientId, null);
});

test('an old reply without a layout keeps its whole text and has no earlier parts; owner messages never do', () => {
  const whole = '第一段。\n\n第二段。';
  assert.deepEqual(mapMessage(cat({ content: whole }), MAIN, cats)?.earlier, []);
  assert.equal(mapMessage(cat({ content: whole }), MAIN, cats)?.text, whole);
  assert.deepEqual(mapMessage(owner(), MAIN, cats)?.earlier, []);
  const failed = cat(streamed('inv_demo_x', ['先看看。'], '没做完。'));
  const unfinished = { ...failed, lifecycle: { kind: 'response', status: 'failed', invocationId: 'inv_demo_x' } };
  assert.deepEqual(mapMessage(unfinished, MAIN, cats)?.earlier, []);
  assert.equal(mapMessage(unfinished, MAIN, cats)?.text, '先看看。\n\n没做完。');
});

test('Markdown text is passed through untouched, in-app links included', () => {
  const text = '看[这条](/thread/thread_demo_main?message=msg_demo_0150)和[这组](/group/group:demo_inference)。\n\n- 第二行 **加粗**';
  assert.equal(mapMessage(cat({ content: text }), MAIN, cats)?.text, text);
});

test('cards keep only their action labels; every other block kind is a one-line placeholder', () => {
  assert.deepEqual(
    mapBlock({ kind: 'card', v: 1, id: 'b', title: '要重试吗', bodyMarkdown: '合成失败', tone: 'danger', actions: [{ label: '重新合成', action: 'tts.retry', payload: { x: 1 } }] }),
    { kind: 'card', title: '要重试吗', body: '合成失败', tone: 'danger', actions: [{ label: '重新合成' }] },
  );
  assert.deepEqual(mapBlock({ type: 'card', title: '旧写法' }), { kind: 'card', title: '旧写法', body: '' });
  assert.deepEqual(mapBlock({ kind: 'diff', filePath: 'src/demo.ts', diff: '+1' }), { kind: 'unsupported', title: 'src/demo.ts' });
  assert.deepEqual(mapBlock({ kind: 'checklist', title: '上线清单', items: [] }), { kind: 'unsupported', title: '上线清单' });
  assert.deepEqual(mapBlock({ kind: 'audio', url: '/demo.mp3' }), { kind: 'unsupported', title: '语音' });
  assert.deepEqual(mapBlock({ kind: 'something-new' }), { kind: 'unsupported', title: '附件' });
  assert.deepEqual(blocksOf(undefined), []);
  assert.deepEqual(blocksOf({ rich: { v: 1, blocks: [null, { kind: 'file', fileName: 'demo.pdf' }] } }), [{ kind: 'unsupported', title: 'demo.pdf' }]);
});

test('a cards-only message (no text) is kept', () => {
  const m = mapMessage(cat({ content: '', extra: { rich: { v: 1, blocks: [{ kind: 'card', title: '只有卡片' }] } } }), MAIN, cats);
  assert.deepEqual(m?.blocks, [{ kind: 'card', title: '只有卡片', body: '' }]);
  assert.equal(m?.text, '');
});

test('the author is the cat that wrote the message; a cat without a model omits it', () => {
  const m = mapMessage(cat({ from: { kind: 'agent', catId: 'demo-cat' }, catId: 'demo-cat' }), MAIN, cats);
  assert.deepEqual(m?.author, { kind: 'cat', catId: 'demo-cat', name: '示例猫' });
});

test('watcher, hold-ball, schedule and approval notices are dropped; system warnings are kept as other', () => {
  const dropped: UpstreamMessage[] = [
    cat({ extra: { watcher: { kind: 'nudge' } } }),
    cat({ extra: { scheduler: { taskId: 't' } } }),
    { id: 'h', type: 'connector', from: { kind: 'system', service: 'hold-ball' }, source: { connector: 'hold-ball' }, content: '持球', timestamp: 1 },
    { id: 's', type: 'connector', from: { kind: 'external', connectorId: 'scheduler' }, source: { connector: 'scheduler' }, content: '定时', timestamp: 1 },
    { id: 'a', type: 'connector', from: { kind: 'system', service: 'approval' }, source: { connector: 'approval-hub' }, content: '已批准', timestamp: 1 },
    { id: 'w', type: 'connector', source: { connector: 'watcher-panel' }, from: { kind: 'external', connectorId: 'watcher-panel' }, content: 'x', timestamp: 1 },
    { id: 'sys', type: 'system', from: { kind: 'system', service: 'scheduler' }, content: 'x', timestamp: 1 },
    owner({ type: 'connector' }),
  ];
  for (const m of dropped) assert.equal(mapMessage(m, MAIN, cats), null, m.id);
  const warning = mapMessage(
    { id: 'warn', type: 'connector', from: { kind: 'system', service: 'x' }, source: { connector: 'system-warning', label: '系统提示' }, content: '回复失败', timestamp: 5 },
    MAIN,
    cats,
  );
  assert.deepEqual(warning?.author, { kind: 'other', name: '系统提示' });
});

test('owner speech is from.kind user and not connector/system', () => {
  assert.equal(classifyMessage(owner()), 'owner');
  assert.equal(classifyMessage(owner({ type: 'connector' })), 'drop');
  assert.equal(classifyMessage(owner({ type: 'system' })), 'drop');
  assert.equal(classifyMessage(cat()), 'cat');
});

test('quotes: the owner quote-and-comment wins; deleted or scheduler reply previews are not quotes', () => {
  const m = mapMessage(
    owner({
      content: '',
      contentBlocks: [{ type: 'context_attachment', attachment: { kind: 'quote', text: '原句', comment: '我的批注', source: { kind: 'message', messageId: 'msg_demo_1' } } }],
      replyTo: 'msg_demo_2',
      replyPreview: { content: '别的' },
    }),
    MAIN,
    cats,
  );
  assert.equal(m?.text, '我的批注');
  assert.deepEqual(m?.quote, { text: '原句', sourceMessageId: 'msg_demo_1' });
  assert.equal(mapMessage(cat({ replyTo: 'x', replyPreview: { content: '', deleted: true } }), MAIN, cats)?.quote, null);
  assert.equal(mapMessage(cat({ replyTo: 'x', replyPreview: { content: '定时触发', kind: 'scheduler_trigger' } }), MAIN, cats)?.quote, null);
});

test('history cursors come from the known timeline time, else the id prefix', () => {
  assert.equal(cursorFor('0001700000000000-000001-0000demo'), '1700000000000:0001700000000000-000001-0000demo');
  assert.equal(cursorFor('x', 42), '42:x');
  assert.equal(cursorFor('msg_demo_0001'), null);
});
