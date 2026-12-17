import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDecisionPayload,
  buildDonePayload,
  PushMonitor,
  readPushConfigFromValues,
} from '../runtime/notifier.js';

function hostWith(values: Record<string, unknown>) {
  return {
    config: { get: async (key: string) => values[key] },
    secrets: { get: async () => undefined },
    log: () => {},
  };
}

test('legacy pushEvents maps to the independent switches and explicit settings win', () => {
  const decisionsOnly = readPushConfigFromValues({ pushEvents: 'decisions_only' }, '');
  assert.equal(decisionsOnly.notifyConfirmations, true);
  assert.equal(decisionsOnly.notifyMentions, true);
  assert.equal(decisionsOnly.notifyDone, false);

  const both = readPushConfigFromValues({ pushEvents: 'decisions_and_done' }, '');
  assert.equal(both.notifyDone, true);

  const explicit = readPushConfigFromValues(
    {
      pushEvents: 'decisions_and_done',
      pushOnConfirmations: false,
      pushOnMentions: true,
      pushOnDone: false,
      pushTiming: 'always',
    },
    '',
  );
  assert.equal(explicit.notifyConfirmations, false);
  assert.equal(explicit.notifyMentions, true);
  assert.equal(explicit.notifyDone, false);
  assert.equal(explicit.timing, 'always');
  assert.equal(readPushConfigFromValues({}, '').timing, 'leaving');
});

test('decision and done text sent to WeChat holds only a category hint', () => {
  const approval = buildDecisionPayload([
    { id: 'd1', kind: 'approval', catName: '布偶猫', threadTitle: '机密项目', summary: '运行私有命令' },
  ]);
  assert.equal(approval.wechatText, '【UU 远程】猫猫需要你确认，请回到 Clowder 查看。');
  const mention = buildDecisionPayload([
    { id: 'd2', kind: 'mention', catName: '缅因猫', threadTitle: '客户名单', summary: '@了你' },
  ]);
  assert.equal(mention.wechatText, '【UU 远程】猫猫 @ 了你，请回到 Clowder 查看。');
  const done = buildDonePayload({ catNames: ['布偶猫'], threadTitle: '提交密钥', catIds: ['opus'] });
  assert.equal(done.wechatText, '【UU 远程】猫猫完成了长任务，请回到 Clowder 查看结果。');
  for (const payload of [approval, mention, done]) {
    assert.doesNotMatch(payload.wechatText, /机密项目|私有命令|客户名单|布偶猫|缅因猫|提交密钥/);
    assert.doesNotMatch(
      `${payload.title}\n${payload.summary}\n${payload.markdown}`,
      /机密项目|私有命令|客户名单|布偶猫|缅因猫|提交密钥/,
    );
  }
});

test('event switches suppress only their own events and never replay suppressed ones', async () => {
  let now = 1_700_000_000_000;
  const baseline = [{ id: 'd0', kind: 'approval', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }];
  let snapshot: { decisions: Array<Record<string, unknown>>; activeExecutions: Array<Record<string, unknown>> } = {
    decisions: baseline,
    activeExecutions: [],
  };
  const deliveries: Array<{ payload: Record<string, unknown>; requestId: string }> = [];
  const host = hostWith({
    pushChannel: 'wechat-personal',
    pushOnConfirmations: false,
    pushOnMentions: true,
    pushOnDone: false,
  });
  const monitor = new PushMonitor({
    host,
    service: {
      snapshotForPush: async () => snapshot,
      deliverWechatNotice: async (payload: Record<string, unknown>, options: { requestId?: string } = {}) => {
        deliveries.push({ payload, requestId: String(options.requestId ?? '') });
        return { sent: true };
      },
    },
    displayProbe: async () => ({ supported: true, presence: { anyScreenUnlockedAndOpen: false } }),
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    snapshot = {
      decisions: [
        ...baseline,
        { id: 'd-approval', kind: 'approval', catName: '布偶猫', threadTitle: '私密任务', summary: '不应发送' },
        { id: 'd-mention', kind: 'mention', catName: '缅因猫', threadTitle: '私密任务', summary: '有人 @ 你' },
      ],
      activeExecutions: [],
    };
    await monitor.tick();
    assert.equal(deliveries.length, 1, 'only the enabled mention event is sent');
    assert.equal(deliveries[0]?.payload.wechatText, '【UU 远程】猫猫 @ 了你，请回到 Clowder 查看。');
    assert.match(deliveries[0]?.requestId ?? '', /^uu-decision-[a-f0-9]{32}$/);

    await monitor.tick();
    assert.equal(deliveries.length, 1, 'no replay of the seen event');

    snapshot = {
      decisions: [],
      activeExecutions: [{ executionId: 'run-a', catId: 'opus', catName: '布偶猫', threadId: 't1', threadTitle: '长任务' }],
    };
    await monitor.tick();
    now += 11_000;
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    now += 16_000;
    await monitor.tick();
    assert.equal(deliveries.length, 1, 'disabled completion notifications stay silent');
  } finally {
    monitor.stop();
  }
});

test('always timing bypasses an open screen and unknown screen state sends rather than suppressing', async () => {
  for (const scenario of [
    { timing: 'always', probe: async () => ({ supported: true, presence: { anyScreenUnlockedAndOpen: true } }) },
    { timing: 'leaving', probe: async () => ({ supported: true, presence: {} }) },
    { timing: 'leaving', probe: async () => { throw new Error('probe unavailable'); } },
  ]) {
    let now = 1_700_000_000_000;
    let snapshot = {
      decisions: [{ id: 'old', kind: 'approval', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }],
      activeExecutions: [],
    };
    const deliveries: Array<Record<string, unknown>> = [];
    const host = hostWith({
      pushChannel: 'wechat-personal',
      pushTiming: scenario.timing,
    });
    const monitor = new PushMonitor({
      host,
      service: {
        snapshotForPush: async () => snapshot,
        deliverWechatNotice: async (payload: Record<string, unknown>) => {
          deliveries.push(payload);
          return { sent: true };
        },
      },
      displayProbe: scenario.probe,
      pollIntervalMs: 60_000,
      now: () => now,
    });
    try {
      await monitor.start();
      snapshot = {
        decisions: [
          { id: 'old', kind: 'approval', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' },
          { id: 'new', kind: 'approval', catName: '缅因猫', threadTitle: '新待办', summary: '新事项' },
        ],
        activeExecutions: [],
      };
      await monitor.tick();
      assert.equal(deliveries.length, 1, `${scenario.timing} / ${String(scenario.probe)}`);
    } finally {
      monitor.stop();
    }
  }
});

test('leaving timing suppresses on an unlocked open screen and does not backfill it later', async () => {
  let now = 1_700_000_000_000;
  let unlocked = true;
  let snapshot = {
    decisions: [{ id: 'old', kind: 'approval', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }],
    activeExecutions: [],
  };
  const deliveries: Array<Record<string, unknown>> = [];
  const host = hostWith({ pushChannel: 'wechat-personal', pushTiming: 'leaving' });
  const monitor = new PushMonitor({
    host,
    service: {
      snapshotForPush: async () => snapshot,
      deliverWechatNotice: async (payload: Record<string, unknown>) => {
        deliveries.push(payload);
        return { sent: true };
      },
    },
    displayProbe: async () => ({ supported: true, presence: { anyScreenUnlockedAndOpen: unlocked } }),
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    snapshot = {
      decisions: [
        { id: 'old', kind: 'approval', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' },
        { id: 'new', kind: 'approval', catName: '缅因猫', threadTitle: '新待办', summary: '新事项' },
      ],
      activeExecutions: [],
    };
    await monitor.tick();
    assert.equal(deliveries.length, 0, 'screen is open and unlocked: automatic reminder is suppressed');
    unlocked = false;
    await monitor.tick();
    assert.equal(deliveries.length, 0, 'suppressed event is not replayed after locking');
  } finally {
    monitor.stop();
  }
});
