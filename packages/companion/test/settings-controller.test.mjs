import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SettingsController } from '../src/settings-controller.mjs';

const values = (overrides = {}) => ({
  dutyCatProfileId: 'fable-5',
  skin: 'xianxian-codex',
  ballSize: 72,
  behaviorEnabled: true,
  proactivePolicy: 'quiet-badge',
  personaTone: '温暖、简短、不啰嗦',
  householdReadsAllowed: true,
  appAssistEnabled: false,
  ...overrides,
});
const settings = (overrides = {}) => ({
  kind: 'settings', status: 'available', values: values(),
  companions: [
    { catProfileId: 'fable-5', displayName: '宪宪', available: true },
    { catProfileId: 'codex-sol', displayName: '砚砚', available: true },
    { catProfileId: 'gemini38', displayName: '烁烁', available: false },
  ],
  selectedCompanionStatus: 'available',
  ...overrides,
});
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function fixture(overrides = {}) {
  const calls = [], states = [];
  let current = settings();
  const client = {
    readSettings: async () => { calls.push(['read']); return current; },
    updateSetting: async (field, value) => {
      calls.push(['update', field, value]);
      current = { ...current, values: { ...current.values, [field]: value } };
      return { kind: 'settings-update', field, outcome: 'saved', callStatus: 'unchanged',
        applies: field === 'personaTone' ? 'next_call' : 'now' };
    },
    resetPosition: async () => { calls.push(['reset']); return { kind: 'ok' }; },
    disableCompanion: async () => { calls.push(['disable']); return { kind: 'companion-lifecycle', action: 'disable', outcome: 'disabled' }; },
    ...overrides,
  };
  const timers = [];
  const schedule = (callback, ms) => { const timer = { callback, ms, cancelled: false, ran: false }; timers.push(timer); return timer; };
  const cancel = timer => { timer.cancelled = true; };
  const controller = new SettingsController({ client, changed: state => states.push(structuredClone(state)), schedule, cancel });
  /** Fires the one pending timer (the backoff), then lets the read it starts answer. */
  const elapse = async () => {
    const pending = timers.filter(timer => !timer.ran && !timer.cancelled);
    assert.equal(pending.length, 1, 'exactly one backoff is waiting');
    pending[0].ran = true; pending[0].callback();
    await new Promise(resolve => setImmediate(resolve));
    return pending[0].ms;
  };
  return { controller, client, calls, states, timers, elapse, setCurrent: value => { current = value; } };
}

test('settings read preserves unavailable saved selection instead of choosing the first cat', async () => {
  const f = fixture({ readSettings: async () => {
    f.calls.push(['read']);
    return settings({ values: values({ dutyCatProfileId: 'retired-cat' }), selectedCompanionStatus: 'unavailable' });
  } });
  await f.controller.load();
  assert.equal(f.controller.state.phase, 'ready');
  assert.equal(f.controller.state.values.dutyCatProfileId, 'retired-cat');
  assert.equal(f.controller.state.selectedCompanionStatus, 'unavailable');
});

test('a pure preference saves once, reads back canonical truth, and reports immediate application', async () => {
  const f = fixture();
  await f.controller.load();
  await f.controller.requestUpdate('behaviorEnabled', false);
  assert.deepEqual(f.calls, [['read'], ['update', 'behaviorEnabled', false], ['read']]);
  assert.equal(f.controller.state.values.behaviorEnabled, false);
  assert.deepEqual(f.controller.state.notice, {
    kind: 'saved', field: 'behaviorEnabled', callStopped: false, applies: 'now',
  });
});

test('a call-sensitive change waits for confirmation and never restarts after stop-then-save failure', async () => {
  const f = fixture({
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      return { kind: 'settings-update', field, outcome: 'rejected', callStatus: 'stopped', reason: 'save_failed' };
    },
  });
  await f.controller.load();
  await f.controller.requestUpdate('householdReadsAllowed', false, { confirm: true });
  assert.deepEqual(f.calls, [['read']]);
  assert.equal(f.controller.state.page, 'confirm');
  assert.equal(f.controller.state.confirmation.field, 'householdReadsAllowed');

  await f.controller.confirm();
  assert.deepEqual(f.calls, [['read'], ['update', 'householdReadsAllowed', false], ['read']]);
  assert.equal(f.controller.state.values.householdReadsAllowed, true);
  assert.deepEqual(f.controller.state.notice, {
    kind: 'rejected', field: 'householdReadsAllowed', callStopped: true, reason: 'save_failed',
  });
  assert.deepEqual(f.controller.state.retry, { field: 'householdReadsAllowed', value: false });
  assert.equal(f.calls.some(([kind]) => ['prepare', 'connect'].includes(kind)), false);
});

test('an unavailable selection asks for a new choice instead of retrying the same stale id', async () => {
  const f = fixture({ updateSetting: async (field, value) => {
    f.calls.push(['update', field, value]);
    return { kind: 'settings-update', field, outcome: 'rejected', callStatus: 'unchanged',
      reason: 'selection_unavailable' };
  } });
  await f.controller.load();
  await f.controller.requestUpdate('dutyCatProfileId', 'codex-sol');
  assert.equal(f.controller.state.notice.reason, 'selection_unavailable');
  assert.equal(f.controller.state.retry, null);
});

test('unknown settlement is resolved by readback and never automatically replays the update', async () => {
  let current = settings();
  const f = fixture({
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      current = { ...current, values: { ...current.values, [field]: value } };
      return { kind: 'settings-update', field, outcome: 'unconfirmed', callStatus: 'unchanged', reconcile: 'settings.read' };
    },
    readSettings: async () => { f.calls.push(['read']); return current; },
  });
  await f.controller.load();
  await f.controller.requestUpdate('skin', 'yanyan-codex');
  assert.equal(f.calls.filter(([kind]) => kind === 'update').length, 1);
  assert.equal(f.controller.state.values.skin, 'yanyan-codex');
  assert.deepEqual(f.controller.state.notice, {
    kind: 'reconciled_saved', field: 'skin', callStopped: false,
  });
});

test('unknown settlement that reads back the old value offers only an explicit retry', async () => {
  const f = fixture({
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      return { kind: 'settings-update', field, outcome: 'unconfirmed', callStatus: 'stopped', reconcile: 'settings.read' };
    },
  });
  await f.controller.load();
  await f.controller.requestUpdate('dutyCatProfileId', 'codex-sol', { confirm: true });
  await f.controller.confirm();
  assert.equal(f.calls.filter(([kind]) => kind === 'update').length, 1);
  assert.equal(f.controller.state.values.dutyCatProfileId, 'fable-5');
  assert.deepEqual(f.controller.state.notice, {
    kind: 'reconciled_not_saved', field: 'dutyCatProfileId', callStopped: true,
  });
  assert.deepEqual(f.controller.state.retry, { field: 'dutyCatProfileId', value: 'codex-sol' });
});

test('a lost update reply uses canonical readback instead of staying falsely unconfirmed', async () => {
  let current = settings();
  const f = fixture({
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      current = { ...current, values: { ...current.values, [field]: value } };
      throw new Error('reply lost');
    },
    readSettings: async () => { f.calls.push(['read']); return current; },
  });
  await f.controller.load();
  await f.controller.requestUpdate('skin', 'yanyan-codex');
  assert.equal(f.controller.state.values.skin, 'yanyan-codex');
  assert.deepEqual(f.controller.state.notice, {
    kind: 'reconciled_saved', field: 'skin', callStopped: false,
  });
  assert.equal(f.controller.state.retry, null);
});

test('a lost update reply that reads the old value offers only an explicit retry', async () => {
  const f = fixture({ updateSetting: async (field, value) => {
    f.calls.push(['update', field, value]);
    throw new Error('reply lost');
  } });
  await f.controller.load();
  await f.controller.requestUpdate('behaviorEnabled', false);
  assert.equal(f.controller.state.values.behaviorEnabled, true);
  assert.deepEqual(f.controller.state.notice, {
    kind: 'reconciled_not_saved', field: 'behaviorEnabled', callStopped: false,
  });
  assert.deepEqual(f.controller.state.retry, { field: 'behaviorEnabled', value: false });
  assert.equal(f.calls.filter(([kind]) => kind === 'update').length, 1, 'readback never auto-replays the write');
});

test('a late settings read cannot overwrite a newer read', async () => {
  const first = deferred();
  let reads = 0;
  const f = fixture({ readSettings: async () => {
    f.calls.push(['read']);
    reads += 1;
    if (reads === 1) return first.promise;
    return settings({ values: values({ ballSize: 120 }) });
  } });
  const old = f.controller.load();
  const recent = f.controller.load();
  await recent;
  first.resolve(settings({ values: values({ ballSize: 48 }) }));
  await old;
  assert.equal(f.controller.state.values.ballSize, 120);
});

test('reset is direct but disabling the installed companion requires confirmation', async () => {
  const f = fixture();
  await f.controller.load();
  await f.controller.resetPosition();
  f.controller.requestDisable();
  assert.deepEqual(f.calls, [['read'], ['reset']]);
  assert.equal(f.controller.state.page, 'disable');
  await f.controller.confirm();
  assert.deepEqual(f.calls, [['read'], ['reset'], ['disable']]);
  assert.equal(f.controller.state.phase, 'disabled');
});

test('reopening during an in-flight save cannot invalidate its settlement or strand saving', async () => {
  const update = deferred();
  const f = fixture({ updateSetting: async (field, value) => {
    f.calls.push(['update', field, value]);
    return update.promise;
  } });
  await f.controller.load();
  const saving = f.controller.requestUpdate('behaviorEnabled', false);
  await f.controller.load({ preserveSettlement: true });
  update.resolve({ kind: 'settings-update', field: 'behaviorEnabled', outcome: 'rejected',
    callStatus: 'unchanged', reason: 'save_failed' });
  await saving;
  assert.equal(f.controller.state.saving, false);
  assert.equal(f.controller.state.notice.kind, 'rejected');
  assert.deepEqual(f.controller.state.retry, { field: 'behaviorEnabled', value: false });
  await f.controller.requestUpdate('proactivePolicy', 'ambient');
  assert.equal(f.calls.filter(([kind]) => kind === 'update').length, 2);
});

test('settlement stays on its originating settings page and reports trusted call-stop truth', async () => {
  const f = fixture({ updateSetting: async (field, value) => {
    f.calls.push(['update', field, value]);
    return { kind: 'settings-update', field, outcome: 'saved', callStatus: 'stopped', applies: 'now' };
  } });
  await f.controller.load();
  f.controller.navigate('look');
  await f.controller.requestUpdate('skin', 'yanyan-codex');
  assert.equal(f.controller.state.page, 'look');
  await f.controller.requestUpdate('householdReadsAllowed', false, { confirm: true });
  const settlement = await f.controller.confirm();
  assert.deepEqual(settlement, { callStopped: true });
});

test('a failed disable returns to a visible retryable settings page', async () => {
  const f = fixture({ disableCompanion: async () => {
    f.calls.push(['disable']);
    throw new Error('lifecycle failed');
  } });
  await f.controller.load();
  f.controller.requestDisable();
  const settlement = await f.controller.confirm();
  assert.deepEqual(settlement, { callStopped: null });
  assert.equal(f.controller.state.page, 'main');
  assert.equal(f.controller.state.saving, false);
  assert.equal(f.controller.state.notice.kind, 'disable_failed');
  f.controller.requestDisable();
  assert.equal(f.controller.state.page, 'disable');
  assert.equal(f.calls.filter(([kind]) => kind === 'disable').length, 1);
});

test('retrying a call-sensitive write can return through the same confirmation gate', async () => {
  let attempts = 0;
  const f = fixture({ updateSetting: async (field, value) => {
    f.calls.push(['update', field, value]);
    attempts += 1;
    return attempts === 1
      ? { kind: 'settings-update', field, outcome: 'rejected', callStatus: 'stop_failed', reason: 'call_stop_failed' }
      : { kind: 'settings-update', field, outcome: 'saved', callStatus: 'stopped', applies: 'now' };
  } });
  await f.controller.load();
  await f.controller.requestUpdate('householdReadsAllowed', false, { confirm: true });
  await f.controller.confirm();
  assert.deepEqual(f.controller.state.retry, { field: 'householdReadsAllowed', value: false });

  await f.controller.retry({ confirm: true });
  assert.equal(f.calls.filter(([kind]) => kind === 'update').length, 1);
  assert.equal(f.controller.state.page, 'confirm');
  assert.equal(f.controller.state.confirmation.field, 'householdReadsAllowed');
  assert.equal(f.controller.state.confirmation.value, false);
  assert.deepEqual(await f.controller.confirm(), { callStopped: true });
  assert.equal(f.calls.filter(([kind]) => kind === 'update').length, 2);
});

test('a successful reopen read clears a stale unconfirmed projection', async () => {
  let reads = 0;
  const f = fixture({
    updateSetting: async (field, value) => { f.calls.push(['update', field, value]); throw new Error('reply lost'); },
    readSettings: async () => {
      f.calls.push(['read']); reads += 1;
      if (reads === 2) throw new Error('readback unavailable');
      return settings();
    },
  });
  await f.controller.load();
  await f.controller.requestUpdate('ballSize', 96);
  assert.equal(f.controller.state.notice.kind, 'unconfirmed');
  await f.controller.load({ preserveSettlement: true });
  assert.equal(f.controller.state.notice, null);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const settlement = state => ({ page: state.page, notice: state.notice, retry: state.retry, confirmation: state.confirmation });
const pendingReads = f => {
  const replies = [];
  f.client.readSettings = () => { f.calls.push(['read']); const reply = deferred(); replies.push(reply); return reply.promise; };
  return replies;
};

test('settings-invalidated: one notice reads once and applies the values only, with no loading shown', async () => {
  const f = fixture();
  await f.controller.load();
  f.controller.navigate('look');
  await f.controller.requestUpdate('skin', 'yanyan-codex');
  const before = settlement(f.controller.state);
  f.setCurrent(settings({ values: values({ skin: 'yanyan-codex', ballSize: 96 }) }));
  f.calls.length = 0; f.states.length = 0;
  await f.controller.invalidate();
  assert.deepEqual(f.calls, [['read']], 'one settings.read, never a write');
  assert.equal(f.controller.state.values.ballSize, 96);
  assert.equal(f.controller.state.phase, 'ready');
  assert.deepEqual(settlement(f.controller.state), before, 'page, notice, retry and confirmation exactly as they were');
  assert.deepEqual(f.states.map(state => state.phase), ['ready'], 'nothing shows loading');
});

test('settings-invalidated: a pending confirmation stays open while the values refresh', async () => {
  const f = fixture();
  await f.controller.load();
  await f.controller.requestUpdate('dutyCatProfileId', 'codex-sol', { confirm: true });
  f.setCurrent(settings({ values: values({ ballSize: 48 }) }));
  await f.controller.invalidate();
  assert.equal(f.controller.state.page, 'confirm');
  assert.deepEqual(f.controller.state.confirmation, { kind: 'setting', field: 'dutyCatProfileId', value: 'codex-sol', returnPage: 'main' });
  assert.equal(f.controller.state.values.ballSize, 48);
  assert.deepEqual(f.calls, [['read'], ['read']], 'no write until the owner confirms');
});

test('settings-invalidated: an unconfirmed save whose readback failed stays unconfirmed after a successful automatic read', async () => {
  let reads = 0;
  const f = fixture({
    readSettings: async () => {
      f.calls.push(['read']); reads += 1;
      if (reads === 2) throw new Error('readback unavailable');
      return settings({ values: values({ ballSize: reads >= 3 ? 96 : 72 }) });
    },
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      return { kind: 'settings-update', field, outcome: 'unconfirmed', callStatus: 'stopped', reconcile: 'settings.read' };
    },
  });
  await f.controller.load();
  await f.controller.requestUpdate('householdReadsAllowed', false, { confirm: true });
  await f.controller.confirm();
  assert.deepEqual(f.controller.state.notice, { kind: 'unconfirmed', field: 'householdReadsAllowed', callStopped: true });
  const before = settlement(f.controller.state);
  await f.controller.invalidate();
  assert.equal(f.controller.state.values.ballSize, 96, 'the values are the newest Host truth');
  assert.deepEqual(settlement(f.controller.state), before, 'a read proves neither the write nor the call stop');
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'update'), [['update', 'householdReadsAllowed', false]]);

  await f.controller.load({ preserveSettlement: true });
  assert.equal(f.controller.state.notice, null, 'a reopen keeps its own semantics and clears the unknown on success');
});

test('settings-invalidated: manual 重读 still clears an unconfirmed notice as before', async () => {
  let reads = 0;
  const f = fixture({
    readSettings: async () => {
      f.calls.push(['read']); reads += 1;
      if (reads === 2) throw new Error('readback unavailable');
      return settings();
    },
    updateSetting: async (field, value) => { f.calls.push(['update', field, value]); throw new Error('reply lost'); },
  });
  await f.controller.load();
  await f.controller.requestUpdate('ballSize', 96);
  await f.controller.invalidate();
  assert.equal(f.controller.state.notice.kind, 'unconfirmed');
  await f.controller.load();
  assert.equal(f.controller.state.notice, null);
  assert.equal(f.controller.state.retry, null);
});

test('settings-invalidated: one failed read stays pending and converges with no second notice', async () => {
  let reads = 0;
  const f = fixture();
  await f.controller.load();
  f.controller.navigate('look');
  await f.controller.requestUpdate('skin', 'yanyan-codex');
  const before = structuredClone(f.controller.state);
  f.client.readSettings = async () => {
    f.calls.push(['read']); reads += 1;
    return reads === 1 ? { kind: 'settings', status: 'unavailable', reason: 'temporarily_unavailable' }
      : settings({ values: values({ skin: 'yanyan-codex', ballSize: 96 }) });
  };
  f.states.length = 0;
  const refresh = f.controller.invalidate();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.deepEqual(f.controller.state, before, 'not 设置暂时读不到: page, values and notice stay');
  assert.deepEqual(f.states, [], 'nothing was shown');
  assert.equal(await f.elapse(), 1000, 'read again after 1 s');
  await refresh;
  assert.equal(reads, 2);
  assert.equal(f.controller.state.values.ballSize, 96, 'the Host recovered and the size arrives without another notice');
  assert.deepEqual(settlement(f.controller.state), settlement(before));
  assert.equal(f.timers.filter(timer => !timer.ran && !timer.cancelled).length, 0, 'nothing more is waiting');
});

test('settings-invalidated: repeated failures back off to 30 s, keep an unconfirmed notice, and stop when the page closes', async () => {
  let reads = 0;
  const f = fixture({
    readSettings: async () => { f.calls.push(['read']); reads += 1; if (reads >= 2) throw new Error('read failed'); return settings(); },
    updateSetting: async (field, value) => { f.calls.push(['update', field, value]); throw new Error('reply lost'); },
  });
  await f.controller.load();
  await f.controller.requestUpdate('ballSize', 96);
  const before = settlement(f.controller.state);
  assert.equal(before.notice.kind, 'unconfirmed');
  const refresh = f.controller.invalidate();
  await new Promise(resolve => setImmediate(resolve));
  const delays = [];
  for (let attempt = 0; attempt < 7; attempt += 1) delays.push(await f.elapse());
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.deepEqual(settlement(f.controller.state), before, 'page, unconfirmed notice, retry and confirmation unchanged');
  assert.equal(f.controller.state.phase, 'ready');
  const readsBeforeClose = reads;
  f.controller.close();
  await refresh;
  assert.equal(f.timers.filter(timer => !timer.ran && !timer.cancelled).length, 0, 'the waiting backoff is cancelled');
  assert.equal(reads, readsBeforeClose);
  await f.controller.invalidate();
  assert.equal(reads, readsBeforeClose, 'a closed page reads nothing more');
  assert.deepEqual(f.calls.filter(([kind]) => kind !== 'read'), [['update', 'ballSize', 96]], 'never a write of its own');
});

test('settings-invalidated: notices and a reopen during the backoff keep one loop', async () => {
  let fail = true;
  const f = fixture();
  await f.controller.load();
  f.client.readSettings = async () => {
    f.calls.push(['read']);
    if (fail) throw new Error('read failed');
    return settings({ values: values({ ballSize: 120 }) });
  };
  const refresh = f.controller.invalidate();
  await new Promise(resolve => setImmediate(resolve));
  const reads = () => f.calls.filter(([kind]) => kind === 'read').length;
  const waiting = reads();
  void f.controller.invalidate(); void f.controller.invalidate();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads(), waiting, 'a notice during the backoff starts no read of its own');
  assert.equal(f.timers.filter(timer => !timer.cancelled && !timer.ran).length, 1, 'and no second backoff');

  fail = false;
  await f.controller.load({ preserveSettlement: true });
  assert.equal(f.controller.state.values.ballSize, 120, 'a reopen during the backoff reads at once');
  assert.equal(await f.elapse(), 1000);
  await refresh;
  assert.equal(reads(), waiting + 2, 'the backoff then reads once more, harmlessly');
  assert.equal(f.controller.state.values.ballSize, 120);
  assert.equal(f.timers.filter(timer => !timer.cancelled && !timer.ran).length, 0);
});

test('settings-invalidated: a backoff that ends during a save waits for it, then reads exactly once', async () => {
  let fail = true;
  const update = deferred();
  const f = fixture({
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      await update.promise;
      return { kind: 'settings-update', field, outcome: 'saved', callStatus: 'unchanged', applies: 'now' };
    },
  });
  await f.controller.load();
  f.client.readSettings = async () => {
    f.calls.push(['read']);
    if (fail) throw new Error('read failed');
    return settings({ values: values({ ballSize: 120, behaviorEnabled: false }) });
  };
  const refresh = f.controller.invalidate();
  await new Promise(resolve => setImmediate(resolve));
  const saving = f.controller.requestUpdate('behaviorEnabled', false);
  await new Promise(resolve => setImmediate(resolve));
  await f.elapse();
  await refresh;
  const reads = () => f.calls.filter(([kind]) => kind === 'read').length;
  const duringSave = reads();
  fail = false;
  update.resolve();
  await saving; await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads(), duringSave + 2, 'the save reads back, then the pending notice reads once');
  assert.equal(f.controller.state.values.ballSize, 120);
  assert.deepEqual(f.controller.state.notice, { kind: 'saved', field: 'behaviorEnabled', callStopped: false, applies: 'now' });
  assert.equal(f.timers.filter(timer => !timer.cancelled && !timer.ran).length, 0);
});

test('settings-invalidated: notices in a row keep one read in flight and one more queued, and the last reply wins', async () => {
  const f = fixture();
  const replies = pendingReads(f);
  const first = f.controller.invalidate();
  await flush();
  void f.controller.invalidate(); void f.controller.invalidate(); void f.controller.invalidate();
  await flush();
  assert.equal(f.calls.length, 1, 'only one read in flight');
  replies[0].resolve(settings({ values: values({ ballSize: 60 }) }));
  await flush();
  assert.equal(f.calls.length, 2, 'the three notices became one more read');
  assert.equal(f.controller.state.values.ballSize, 60);
  replies[1].resolve(settings({ values: values({ ballSize: 120 }) }));
  await first;
  assert.equal(f.calls.length, 2);
  assert.equal(f.controller.state.values.ballSize, 120, 'the last reply is what stays');
});

test('settings-invalidated: slow reads and saves converge with no deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = value => new Promise(resolve => setTimeout(() => resolve(value), 2800));
  let current = settings();
  const f = fixture({
    readSettings: () => { f.calls.push(['read']); return slow(current); },
    updateSetting: (field, value) => {
      f.calls.push(['update', field, value]);
      current = settings({ values: values({ ...current.values, [field]: value }) });
      return slow({ kind: 'settings-update', field, outcome: 'saved', callStatus: 'unchanged', applies: 'now' });
    },
  });
  const loading = f.controller.load();
  t.mock.timers.tick(2800); await loading;
  current = settings({ values: values({ ballSize: 96 }) });
  const refresh = f.controller.invalidate();
  t.mock.timers.tick(1400); await flush();
  current = settings({ values: values({ ballSize: 120 }) });
  void f.controller.invalidate();
  t.mock.timers.tick(1400); await flush();
  assert.equal(f.controller.state.values.ballSize, 96, 'the read answered after 2800 ms is applied');
  t.mock.timers.tick(2800); await refresh;
  assert.equal(f.controller.state.values.ballSize, 120, 'the queued read is answered too');
  assert.equal(f.calls.length, 3);

  const saving = f.controller.requestUpdate('behaviorEnabled', false);
  current = settings({ values: values({ ...current.values, personaTone: '安静' }) });
  void f.controller.invalidate();
  t.mock.timers.tick(2800); await flush();
  t.mock.timers.tick(2800); await saving;
  assert.deepEqual(f.calls.slice(3), [['update', 'behaviorEnabled', false], ['read'], ['read']],
    'the save reads back, then the notice it held back reads once');
  t.mock.timers.tick(2800); await flush();
  assert.equal(f.controller.state.values.personaTone, '安静');
  assert.equal(f.controller.state.values.behaviorEnabled, false);
  assert.equal(f.controller.state.notice.kind, 'saved');
});

test('settings-invalidated: an older read that answers late never overwrites a newer one', async () => {
  const f = fixture();
  const replies = pendingReads(f);
  const refresh = f.controller.invalidate();
  await flush();
  const reopen = f.controller.load({ preserveSettlement: true });
  replies[1].resolve(settings({ values: values({ ballSize: 120 }) }));
  await reopen;
  replies[0].resolve(settings({ values: values({ ballSize: 48 }) }));
  await flush();
  assert.equal(f.controller.state.values.ballSize, 120, 'the late older reply is dropped');
  assert.equal(f.calls.length, 3, 'the overtaken notice is read once more');
  replies[2].resolve(settings({ values: values({ ballSize: 120 }) }));
  await refresh;
  assert.equal(f.controller.state.values.ballSize, 120);
});

test('settings-invalidated: a notice during a reopen read waits for it, then reads once', async () => {
  const f = fixture();
  const replies = pendingReads(f);
  const reopen = f.controller.load({ preserveSettlement: true });
  await f.controller.invalidate();
  assert.equal(f.calls.length, 1, 'no second read while the reopen read is open');
  replies[0].resolve(settings({ values: values({ ballSize: 60 }) }));
  await reopen; await flush();
  assert.equal(f.calls.length, 2);
  replies[1].resolve(settings({ values: values({ ballSize: 96 }) }));
  await flush();
  assert.equal(f.controller.state.values.ballSize, 96);
});

test('settings-invalidated: a read in flight when a save starts cannot land after the save reads back', async () => {
  const late = deferred();
  let reads = 0, current = settings();
  const f = fixture({
    readSettings: async () => { f.calls.push(['read']); reads += 1; return reads === 2 ? late.promise : current; },
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      current = settings({ values: values({ ...current.values, [field]: value }) });
      return { kind: 'settings-update', field, outcome: 'saved', callStatus: 'unchanged', applies: 'now' };
    },
  });
  await f.controller.load();
  const refresh = f.controller.invalidate();
  await flush();
  await f.controller.requestUpdate('ballSize', 96);
  assert.equal(f.controller.state.values.ballSize, 96);
  late.resolve(settings({ values: values({ ballSize: 72 }) }));
  await refresh;
  assert.equal(f.controller.state.values.ballSize, 96, 'the save\'s own readback is newer');
  assert.equal(f.controller.state.notice.kind, 'saved');
});

test('settings-invalidated: a notice during a save waits for it, then reads once and keeps its notice', async () => {
  const update = deferred();
  let current = settings();
  const f = fixture({
    readSettings: async () => { f.calls.push(['read']); return current; },
    updateSetting: async (field, value) => {
      f.calls.push(['update', field, value]);
      await update.promise;
      current = settings({ values: values({ ...current.values, [field]: value }) });
      return { kind: 'settings-update', field, outcome: 'saved', callStatus: 'unchanged', applies: 'now' };
    },
  });
  await f.controller.load();
  const saving = f.controller.requestUpdate('behaviorEnabled', false);
  await flush();
  await f.controller.invalidate();
  await f.controller.invalidate();
  assert.deepEqual(f.calls, [['read'], ['update', 'behaviorEnabled', false]], 'no read while the save is in progress');
  current = settings({ values: values({ ballSize: 96, behaviorEnabled: false }) });
  update.resolve();
  await saving;
  await flush();
  assert.deepEqual(f.calls, [['read'], ['update', 'behaviorEnabled', false], ['read'], ['read']],
    'the save reads back once, then the waiting notice reads once');
  assert.equal(f.controller.state.values.ballSize, 96);
  assert.deepEqual(f.controller.state.notice, { kind: 'saved', field: 'behaviorEnabled', callStopped: false, applies: 'now' });
  assert.equal(f.controller.state.phase, 'ready');
});

test('settings-invalidated: a disabled companion reads nothing more', async () => {
  const f = fixture();
  await f.controller.load();
  f.controller.requestDisable();
  await f.controller.confirm();
  f.calls.length = 0;
  await f.controller.invalidate();
  assert.deepEqual(f.calls, []);
  assert.equal(f.controller.state.phase, 'disabled');
});
