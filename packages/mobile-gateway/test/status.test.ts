import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyActivity,
  composeStatus,
  conversationStatus,
  KeyedThrottle,
  sameStatus,
  STATUS_TEXT,
  TOOL_TEXT,
  toolPhrase,
  type CatActivity,
  type Clock,
} from '../src/model/status.ts';

const ids = { executionId: 'exec_demo_1', invocationId: 'inv_demo_1' };

function run(events: Parameters<typeof applyActivity>[1][]): CatActivity {
  let a: CatActivity | undefined;
  for (const e of events) a = applyActivity(a, e);
  return a!;
}

test('spawn shows 在想… with the run ids the phone needs for stop', () => {
  assert.deepEqual(composeStatus(run([{ type: 'spawn', at: 10, ...ids }]), 0), { kind: 'thinking', key: 'thinking', text: '在想…', at: 10, ...ids });
});

test('upstream status text beats the tool name; a later tool name wins once the status text is stale', () => {
  const a = run([
    { type: 'spawn', at: 0, ...ids },
    { type: 'status', at: 1000, text: '在跑示例对照' },
    { type: 'tool_use', at: 1500, toolName: 'Bash' },
  ]);
  assert.deepEqual(composeStatus(a, 0), { kind: 'working', text: '在跑示例对照', at: 1500, ...ids }); // the cat's own words: no key
  const later = applyActivity(a, { type: 'tool_use', at: 5000, toolName: 'Edit' });
  assert.deepEqual(composeStatus(later, 0), { kind: 'working', key: 'tool.editCode', text: '在改代码', at: 5000, ...ids });
});

test('tool names read as plain Chinese from the one table, each row with its own stable key', () => {
  assert.deepEqual(toolPhrase('Read'), { key: 'tool.readFile', text: '在读文件' });
  assert.deepEqual(toolPhrase('Edit'), { key: 'tool.editCode', text: '在改代码' });
  assert.deepEqual(toolPhrase('Bash'), { key: 'tool.runCommand', text: '在跑命令' });
  assert.deepEqual(toolPhrase('mcp__cat-cafe-memory__cat_cafe_search_evidence'), { key: 'tool.memory', text: '在搜记忆' });
  assert.deepEqual(toolPhrase('SomethingNew'), { key: 'working', text: STATUS_TEXT.working });
  assert.deepEqual(
    TOOL_TEXT.map(([, key]) => key),
    ['tool.memory', 'tool.readFile', 'tool.searchCode', 'tool.editCode', 'tool.runCommand', 'tool.web', 'tool.delegate', 'tool.message', 'tool.plan', 'tool.waitExternal', 'tool.image'],
  );
});

test('text streaming shows 在回你, done shows 刚回 without run ids, error shows 出错了', () => {
  const streaming = run([{ type: 'spawn', at: 0, ...ids }, { type: 'tool_use', at: 1, toolName: 'Read' }, { type: 'text', at: 2 }]);
  assert.deepEqual(composeStatus(streaming, 0), { kind: 'replying', key: 'replying', text: '在回你', at: 2, ...ids });
  assert.deepEqual(composeStatus(applyActivity(streaming, { type: 'done', at: 3 }), 0), { kind: 'replied', key: 'replied', text: '刚回', at: 3 });
  assert.deepEqual(composeStatus(applyActivity(streaming, { type: 'error', at: 4 }), 0), { kind: 'error', key: 'error', text: '出错了', at: 4 });
  assert.equal(composeStatus(applyActivity(streaming, { type: 'done', at: 5, failed: true }), 0).kind, 'error');
  assert.deepEqual(composeStatus(undefined, 9), { kind: 'idle', key: 'idle', text: '安静', at: 9 });
});

test('a tool step and a handoff carry a stable key next to the same Chinese line; the cat\'s own words carry none', () => {
  const bash = composeStatus(run([{ type: 'spawn', at: 0, ...ids }, { type: 'tool_use', at: 1, toolName: 'Bash' }]), 0);
  assert.deepEqual(bash, { kind: 'working', key: 'tool.runCommand', text: '在跑命令', at: 1, ...ids });
  const unknown = composeStatus(run([{ type: 'spawn', at: 0 }, { type: 'tool_use', at: 1, toolName: 'SomethingNew' }]), 0);
  assert.deepEqual([unknown.key, unknown.text], ['working', STATUS_TEXT.working]);
  const own = composeStatus(run([{ type: 'spawn', at: 0 }, { type: 'status', at: 1, text: '示例：在对照两组结果' }]), 0);
  const handoff = composeStatus(run([{ type: 'spawn', at: 0 }, { type: 'handoff', at: 1, catName: '示例猫' }]), 0);
  assert.equal(Object.hasOwn(own, 'key'), false);
  assert.deepEqual([handoff.key, handoff.arg, handoff.text], ['handoff', '示例猫', '在交给示例猫']);
  // The same words with and without a key are different statuses (the phone shows them differently).
  assert.equal(sameStatus({ kind: 'working', text: STATUS_TEXT.working, at: 1 }, { kind: 'working', key: 'working', text: STATUS_TEXT.working, at: 1 }), false);
});

test('the leading cat wins while active; otherwise the most recent active cat; otherwise the latest finish', () => {
  const lead = run([{ type: 'spawn', at: 1 }, { type: 'done', at: 2 }]);
  const helper = run([{ type: 'spawn', at: 3 }, { type: 'tool_use', at: 4, toolName: 'Bash' }]);
  assert.equal(conversationStatus(new Map([['opus55', lead], ['sonnet', helper]]), 'opus55', 0).text, '在跑命令');
  const leadActive = run([{ type: 'spawn', at: 5 }]);
  assert.equal(conversationStatus(new Map([['opus55', leadActive], ['sonnet', helper]]), 'opus55', 0).text, '在想…');
  assert.equal(conversationStatus(new Map([['opus55', lead]]), 'opus55', 0).text, '刚回');
});

test('at most one status per conversation per second; what goes out at the window end is what it is then', () => {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => timers.splice(timers.indexOf(h as (typeof timers)[number]), 1),
  };
  const current = new Map<string, string>();
  const sent: Array<[string, string, number]> = [];
  const throttle = new KeyedThrottle((key) => sent.push([key, current.get(key)!, now]), 1000, clock);
  const change = (key: string, value: string) => {
    current.set(key, value);
    throttle.push(key);
  };
  change('a', 'one');
  now = 100;
  change('a', 'two');
  now = 200;
  change('a', 'three');
  change('b', 'other');
  assert.deepEqual(sent, [
    ['a', 'one', 0],
    ['b', 'other', 200],
  ]);
  now = 600;
  current.set('a', 'changed without a push'); // another cat's message made another cat the lead
  now = 1000;
  timers.shift()!.fn();
  assert.deepEqual(sent.at(-1), ['a', 'changed without a push', 1000]);
  now = 1500;
  change('a', 'four');
  assert.equal(sent.length, 3);
  now = 2000;
  timers.shift()!.fn();
  assert.deepEqual(sent.at(-1), ['a', 'four', 2000]);
  throttle.dispose();
});

test('agent_message maps to activity: invocationId is the execution, turnInvocationId the invocation', async () => {
  const { agentEffect } = await import('../src/model/agent-events.ts');
  const name = (id: string) => (id === 'sonnet' ? '宪宪' : id);
  const tool = agentEffect({ type: 'tool_use', catId: 'opus55', toolName: 'Bash', invocationId: 'exec_1', turnInvocationId: 'inv_1' }, 5, name)!;
  assert.deepEqual(tool.activity, { type: 'tool_use', at: 5, toolName: 'Bash', executionId: 'exec_1', invocationId: 'inv_1' });
  const text = agentEffect({ type: 'text', catId: 'opus55', content: '好', textMode: 'replace', turnInvocationId: 'inv_1' }, 6, name)!;
  assert.deepEqual(text.text, { content: '好', mode: 'replace', streamKey: 'inv_1' });
  assert.equal(agentEffect({ type: 'handoff' as string, catId: 'x' }, 1, name), null);
  assert.equal(agentEffect({ type: 'a2a_handoff', catId: 'opus55', targetCatId: 'sonnet' }, 1, name)!.activity?.type, 'handoff');
  assert.equal((agentEffect({ type: 'a2a_handoff', catId: 'opus55', targetCatId: 'sonnet' }, 1, name)!.activity as { catName: string }).catName, '宪宪');
  assert.equal(agentEffect({ type: 'status', catId: 'opus55', content: '停止尚未确认', providerTeardown: 'unconfirmed' }, 1, name), null);
  assert.equal(agentEffect({ type: 'error', catId: 'opus55', errorDisposition: 'transient' }, 1, name), null);
  assert.equal(agentEffect({ type: 'error', catId: 'opus55' }, 1, name)!.settle, true);
  assert.deepEqual(agentEffect({ type: 'done', catId: 'opus55', errorCode: 'X' }, 2, name)!.activity, { type: 'done', at: 2, failed: true });
});
