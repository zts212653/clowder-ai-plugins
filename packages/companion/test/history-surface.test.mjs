import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { CompanionConversation } from '../src/conversation.mjs';
import { TranscriptView } from '../src/transcript-view.mjs';
import { CallTranscriptView } from '../src/call-transcript-view.mjs';
import { SettingsView } from '../src/settings-view.mjs';
import { RecentBubble } from '../src/recent-bubble.mjs';
import { decisionBadge, decisionPresentation, decisionRows } from '../src/decision-view.mjs';
import { DecisionPanel } from '../src/decision-panel.mjs';
import { nativeWorkLabel, normalizeNativeWork } from '../src/native-work-motion.mjs';
import { currentCompanionIdentity } from '../src/companion-identity.mjs';
import { FoldedChatUnread } from '../src/chat-unread.mjs';
import { COMPACT_BALL_SIZE, compactSizeAction } from '../src/compact-size.mjs';
import { WorkOverviewView } from '../src/work-overview.mjs';
import { MeetingStatus, meetingPresentation, renderMeetingStatus } from '../src/meeting-state.mjs';
import { VisibleTextPresentation } from '../src/visible-text-receipt.mjs';
import { ConversationHistory } from '../src/conversation-history.mjs';
import { ReplyLetterController } from '../src/reply-letter-controller.mjs';
import { ReplyLetterView } from '../src/reply-letter-view.mjs';
import { HostConversationDraft } from '../src/conversation-draft.mjs';
import { ConversationSurface } from '../src/conversation-surface.mjs';
import { CallControlsPresentation } from '../src/call-controls-presentation.mjs';
import { CallDuration } from '../src/call-duration.mjs';
import { AppAssistController } from '../src/app-assist-controller.mjs';
import { bindAppAssistCountdown } from '../src/app-assist-countdown.mjs';
import { DeskDeliveryController } from '../src/desk-delivery-controller.mjs';
import { DeskDeliveryView } from '../src/desk-delivery-view.mjs';

const source = readFileSync(process.env.COMPANION_SURFACE_TEST_FILE ?? new URL('../src/surface.mjs', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const CALL_A = '11111111-1111-4111-8111-111111111111';
const CALL_B = '22222222-2222-4222-8222-222222222222';
const historyRow = (id, text = id) => ({
  id, role: 'user', name: '你', text, inputMessageIds: [], responsePhase: null,
  body: { revision: `fixture:${id}`, complete: true, continuation: null },
});
const historyPage = (messages = [], { status = 'available', hasMoreOlder = false, olderCursor = null } = {}) =>
  status === 'available'
    ? { kind: 'conversation', v: 2, status, threadTitle: '猫猫球 · 伴随对话', messages, hasMoreOlder, olderCursor }
    : { kind: 'conversation', v: 2, status };
function fixture() {
  const nodes = new Map(), calls = [], motionCalls = [], historyReads = [];
  const document = { activeElement: null, getElementById: id => nodes.get(id) ?? node(id), querySelectorAll: () => [],
    createElement: () => node(), addEventListener() {} };
  function node(id) {
    const value = { dataset: {}, attributes: {}, textContent: '', hidden: false, children: [], style: {
      setProperty(name, propertyValue) { this[name] = propertyValue; },
    }, value: '', listeners: {},
      ownerDocument: document, scrollTop: 0, scrollHeight: 100, clientHeight: 100,
      setAttribute(name, attributeValue) { this.attributes[name] = String(attributeValue); },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(name, callback) { this.listeners[name] = callback; },
      removeEventListener(name, callback) { if (this.listeners[name] === callback) delete this.listeners[name]; },
      contains(target) { return target === this || this.children.includes(target); },
      querySelector(selector) { return selector === '.empty' ? null : document.getElementById(`${id}${selector}`); },
      querySelectorAll() { return []; },
      append(...rows) { this.children.push(...rows); }, replaceChildren(...rows) { this.children = rows; },
      remove() { const parent = nodes.get('chat-transcript'); parent.children = parent.children.filter(row => row !== this); } };
    if (id) nodes.set(id, value); return value;
  }
  let identity = { phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    meeting: { kind: 'idle', sharing: false, paused: false, sourceLabel: null },
    appAssist: { scopeRef: 'fixture-view-a', revision: 1, status: 'off', offer: null },
    desk: { scopeRef: 'fixture-desk-a', revision: 1, status: 'off', delivery: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 0, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' } };
  let onControls, onVoice, receive, shareState, travelObserver, history = async () => ({ threadTitle: '猫猫球 · 伴随对话', messages: [{ id: 'old', role: 'user', text: '之前的对话', name: '你' }] });
  let callTranscript = async () => ({ kind: 'transcript', scope: { callId: CALL_A, realtimeSessionId: 'rtc-a' }, hasMore: false, rows: [
    { messageId: 'voice-1', role: 'user', text: 'It is like an assistant.', source: {
      kind: 'voice', nativeThreadId: 'thread-native', realtimeSessionId: 'rtc-a', nativeItemId: 'input-1',
    } },
  ] });
  let decisions = async (offset, limit) => ({ kind: 'decisions', status: 'available', approvalCount: 0,
    needsMeCount: 0, otherNeedsMeCount: 0, approvals: [], otherNeedsMe: [],
    page: { offset, limit, hasMoreApprovals: false, hasMoreNeedsMe: false } });
  let work = async () => ({ kind: 'work', v: 1, status: 'unavailable', observedAt: 1,
    scope: { kind: 'current-project', label: 'Cat Café' }, coverage: [
      { source: 'tasks', status: 'unavailable' }, { source: 'messages', status: 'unavailable' },
      { source: 'artifacts', status: 'unavailable' },
    ], active: [], recentDeliveries: [] });
  let settings = { kind: 'settings', status: 'available', values: {
    dutyCatProfileId: 'fable-5', skin: 'xianxian-codex', ballSize: 72, behaviorEnabled: true,
    appAssistEnabled: false,
    proactivePolicy: 'quiet-badge', personaTone: '温暖、简短、不啰嗦', householdReadsAllowed: true,
  }, companions: [{ catProfileId: 'fable-5', displayName: '宪宪', available: true }], selectedCompanionStatus: 'available' };
  let settingsReader = async () => settings;
  let textSender = async (text, clientMessageId) => ({
    kind: 'delivery', delivery: 'accepted', clientMessageId,
    messageId: `message-${clientMessageId}`, callId: CALL_A,
  });
  let draftState = {
    kind: 'conversation-draft', v: 1, status: 'available', scopeRef: 'fixture-scope',
    revision: 0, text: '', writable: true, submissions: [],
  };
  let bodyReader = async () => ({ kind: 'conversation-body', v: 2, status: 'stale' });
  let settingUpdate = async (field, value) => {
    settings = { ...settings, values: { ...settings.values, [field]: value } };
    return { kind: 'settings-update', field, outcome: 'saved', callStatus: 'unchanged',
      applies: field === 'personaTone' ? 'next_call' : 'now' };
  };
  const monitors = [];
  const controls = { panel: 'none', ambient: 'none', remeasure() {}, async show(panel) {
    const previous = this.panel;
    this.panel = panel === 'none' && this.ambient !== 'none' ? this.ambient : panel;
    if (previous !== this.panel) onControls.changed(this.panel);
  },
    async setAmbient(value) { this.ambient = value === true ? 'bubble' : value === false ? 'none' : value; if (['none', 'bubble', 'actions', 'app-assist', 'desk'].includes(this.panel)) await this.show('none'); },
    dismiss() { void this.show('none'); } };
  const client = { state: async () => identity, prepare: async () => ({ ...identity, phase: 'ready' }),
    stop: async () => calls.push('stop'), subscribe: callback => { receive = callback; return () => {}; },
    text: async (text, clientMessageId) => {
      calls.push(['text', text, clientMessageId]);
      return textSender(text, clientMessageId);
    },
    readConversationDraft: async () => { calls.push('draft-read'); return draftState; },
    saveConversationDraft: async (expectedRevision, text, scopeRef) => {
      calls.push(['draft-save', expectedRevision, text, scopeRef]);
      if (scopeRef !== draftState.scopeRef || expectedRevision !== draftState.revision) {
        return { kind: 'conversation-draft', v: 1, status: 'conflict', revision: draftState.revision };
      }
      draftState = { ...draftState, revision: draftState.revision + 1, text };
      return draftState;
    },
    submitConversationText: async (text, clientMessageId, submissionRevision, scopeRef) => {
      calls.push(['text', text, clientMessageId, submissionRevision, scopeRef]);
      let receipt = await textSender(text, clientMessageId);
      if (!('v' in receipt)) receipt = { ...receipt, v: 2 };
      if (receipt.delivery !== 'rejected') {
        const submission = { clientMessageId, text, submissionRevision, receipt };
        draftState = {
          ...draftState,
          text: receipt.delivery === 'accepted' && draftState.revision === submissionRevision ? '' : draftState.text,
          submissions: [...draftState.submissions.filter(value => value.clientMessageId !== clientMessageId), submission],
        };
      }
      return receipt;
    },
    readConversationDelivery: async (clientMessageId, scopeRef) => {
      calls.push(['delivery-read', clientMessageId, scopeRef]);
      return draftState.submissions.find(value => value.clientMessageId === clientMessageId)?.receipt
        ?? { kind: 'delivery', v: 2, delivery: 'unconfirmed', clientMessageId, messageId: null, callId: null };
    },
    inspectF221: async proposalId => { calls.push(`inspect:${proposalId}`); return { kind: 'decision-trial', status: 'trial_confirmed' }; },
    openDecision: async (variantRef, target) => {
      calls.push(`open:${variantRef}:${target}`); return { kind: 'navigation', delivery: 'requested' };
    },
    readWork: () => { calls.push('work-read'); return work(); },
    openWork: async entryRef => { calls.push(`work-open:${entryRef}`); return { kind: 'navigation', delivery: 'applied' }; },
    readDecisions: (offset, limit) => decisions(offset, limit),
    readConversationPage: async (options = {}) => {
      historyReads.push({ ...options });
      calls.push('read');
      const value = await history(options);
      if (value.v === 2) return value;
      return {
        kind: 'conversation', v: 2, status: 'available',
        threadTitle: value.threadTitle ?? '猫猫球 · 伴随对话',
        messages: value.messages.map(message => ({
          ...message, inputMessageIds: [], responsePhase: null,
          body: { revision: `fixture:${message.id}`, complete: true, continuation: null },
        })),
        hasMoreOlder: value.hasMore === true,
        olderCursor: value.hasMore === true ? 'fixture:older' : null,
      };
    },
    readConversationBody: async continuation => { calls.push(['body-read', continuation]); return bodyReader(continuation); },
    readTranscript: () => { calls.push('transcript-read'); return callTranscript(); },
    readSettings: async () => { calls.push('settings-read'); return settingsReader(); },
    updateSetting: async (field, value) => {
      calls.push(['settings-update', field, value]);
      return settingUpdate(field, value);
    },
    settleAppAssist: async (scopeRef, offerRef, action) => {
      calls.push(['app-assist-settle', scopeRef, offerRef, action]);
      return { kind: 'app-assist-settlement', scopeRef, revision: 2, offerRef, action, outcome: 'settled' };
    },
    settleDesk: async (scopeRef, deliveryRef, action, itemRef) => {
      calls.push(['desk-settle', scopeRef, deliveryRef, action, itemRef]);
      return { kind: 'desk-settlement', scopeRef, revision: 3, deliveryRef, action,
        ...(itemRef === undefined ? {} : { itemRef }), outcome: 'settled' };
    },
    readDeskAvatar: async (scopeRef, deliveryRef) => {
      calls.push(['desk-avatar', scopeRef, deliveryRef]);
      return { kind: 'desk-avatar', scopeRef, deliveryRef, image: null };
    },
    readDeskThumbnail: async (scopeRef, deliveryRef, itemRef) => {
      calls.push(['desk-thumbnail', scopeRef, deliveryRef, itemRef]);
      return { kind: 'desk-thumbnail', scopeRef, deliveryRef, itemRef, image: null };
    },
    resetPosition: async () => { calls.push('position-reset'); return { kind: 'ok' }; },
    observePresentation: async observation => { calls.push(['presentation-observe', observation]); return { kind: 'ok' }; },
    disableCompanion: async () => { calls.push('companion-disable'); return { kind: 'companion-lifecycle', action: 'disable', outcome: 'disabled' }; } };
  class VoicePeer { constructor(callback) { onVoice = callback; }
    async connect(mode) { calls.push(['connect', mode]); onVoice({ type: 'connected', callId: CALL_A }); }
    muteMic(value) { calls.push(['microphone', value]); } muteSpeaker() {} async close() { calls.push('close'); } }
  class ScreenShare { constructor(_api, changed) { shareState = changed; }
    async stop() {} async start() { calls.push('screen-pick'); } }
  class PetMotion { setContext(value) { motionCalls.push(value); } syncSnapshot(value) { motionCalls.push({ snapshot: value }); }
    syncNativeSnapshot(value) { motionCalls.push({ snapshot: value }); }
    syncTravel(value) { motionCalls.push({ travel: value }); }
    setPendingDecision(value) { motionCalls.push({ pendingDecision: value }); } signal(value) { motionCalls.push(value); }
    setBehaviorEnabled(value) { motionCalls.push({ behaviorEnabled: value }); }
    setSkin(value) { motionCalls.push({ skin: value }); }
    move() {} stopMove() {} close() {} }
  class NativeWindowTravel { constructor(options) { travelObserver = options; } start() {} setManual() {} close() {} }
  class LivingBody {}
  node('message');
  node('call-message');
  node('lite-call-message');
  node('transcript');
  node('decisions');
  runInNewContext(source.replace(/^import .*;\n/gm, ''), { document, window: { clowderCompanion: {}, addEventListener() {} },
    createCompanionClient: () => client, bindPetControls: (_client, callbacks) => { onControls = callbacks; return controls; },
    CompanionConversation, TranscriptView, CallTranscriptView, SettingsView, RecentBubble, PetMotion, LivingBody, NativeWindowTravel, VoicePeer, ScreenShare,
    DecisionPanel, decisionBadge, decisionPresentation, decisionRows, normalizeNativeWork, nativeWorkLabel, currentCompanionIdentity,
    FoldedChatUnread, COMPACT_BALL_SIZE, compactSizeAction, WorkOverviewView, MeetingStatus, meetingPresentation, renderMeetingStatus,
    VisibleTextPresentation, CallControlsPresentation, CallDuration, AppAssistController, bindAppAssistCountdown,
    DeskDeliveryController, DeskDeliveryView, LIVING_BODY: true,
    ConversationHistory, ReplyLetterController, ReplyLetterView, HostConversationDraft, ConversationSurface,
    explainError: () => '未更新',
    setInterval: callback => { monitors.push(callback); }, clearInterval() {}, queueMicrotask,
    setTimeout, clearTimeout, crypto: { randomUUID: () => 'fixture' } });
  return { calls, historyReads, motionCalls, nodes, controls, action: kind => onControls.action(kind), start: () => onControls.action('begin'), voice: event => onVoice(event),
    tick: () => monitors.forEach(callback => callback()), receive: event => receive(event), share: value => shareState(value),
    travel: value => travelObserver.changed(value),
    history: callback => { history = callback; }, transcript: callback => { callTranscript = callback; }, decisions: callback => { decisions = callback; },
    work: callback => { work = callback; },
    text: callback => { textSender = callback; }, body: callback => { bodyReader = callback; },
    draft: value => { draftState = value; },
    settingsRead: callback => { settingsReader = callback; }, settingsUpdate: callback => { settingUpdate = callback; },
    identity: value => { identity = value; } };
}

test('actual native travel is delivered separately from the Host work snapshot', async () => {
  const f = fixture();
  await flush();
  f.travel({ eventId: 'native-1', status: 'active', dx: -12, dy: 0, expiresAt: Date.now() + 500 });
  assert.ok(f.motionCalls.some(value => value.travel?.eventId === 'native-1'));
});

test('opening history during voice and refreshing it preserves speech without closing audio', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  await f.controls.show('chat'); await flush();
  assert.ok(f.calls.includes('read'), 'an active voice call must not suppress history');
  assert.equal(f.nodes.get('chat-transcript').children[0].textContent, '之前的对话');
  f.voice({ type: 'transcript', callId: CALL_A, role: 'assistant', text: '正在说', itemId: 'output-1' });
  f.tick(); await flush();
  assert.equal(f.nodes.get('chat-transcript').children.at(-1).textContent, '正在说');
  assert.ok(!f.calls.includes('stop')); assert.ok(!f.calls.includes('close'));
});

test('three-second history polling preserves an unsettled app-assist offer from state refresh', async () => {
  const f = fixture(); await flush();
  f.identity({
    phase: 'idle', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    meeting: { kind: 'idle', sharing: false, paused: false, sourceLabel: null },
    appAssist: { scopeRef: 'fixture-view-a', revision: 2, status: 'ready',
      offer: { offerRef: 'offer-a', appName: 'Fixture Writer' } },
    nativeWork: { scopeId: '0123456789abcdef', revision: 0, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
  });

  f.tick(); await flush(); await flush();

  assert.equal(f.controls.ambient, 'app-assist');
  assert.equal(f.controls.panel, 'app-assist');
  assert.equal(f.nodes.get('app-assist-name').textContent, 'Fixture Writer');
  assert.equal(f.calls.some(call => Array.isArray(call) && call[0] === 'app-assist-settle'), false);
});

test('a desk delivery waits behind an app-assist prompt, then shows once and dismisses through the Host', async () => {
  const f = fixture(); await flush();
  const base = {
    phase: 'idle', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    meeting: { kind: 'idle', sharing: false, paused: false, sourceLabel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 0, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
  };
  const delivery = { deliveryRef: 'delivery-1', mode: 'single',
    from: { catId: 'codex61-sol', displayName: '小太阳', role: 'watcher' },
    items: [{ itemRef: 'item-sheet', kind: 'work', title: '六猫岛 · 单采肖像参考', sentence: '鲸鲸那三格，照他的头像画就行。',
      source: { conversationTitle: '「视频」自媒体视频运营' }, action: 'open', thumbnail: true }], more: 0 };
  f.identity({ ...base,
    appAssist: { scopeRef: 'fixture-view-a', revision: 2, status: 'ready', offer: { offerRef: 'offer-a', appName: 'Fixture Writer' } },
    desk: { scopeRef: 'fixture-desk-a', revision: 2, status: 'ready', delivery } });
  f.tick(); await flush(); await flush();

  assert.equal(f.controls.panel, 'app-assist', 'the short app-assist prompt keeps its turn');
  assert.equal(f.calls.some(call => Array.isArray(call) && call[0] === 'desk-settle'), false,
    'a delivery hidden behind another panel has not been shown');
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'desk-thumbnail' && call[3] === 'item-sheet'));
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'desk-avatar' && call[2] === 'delivery-1'));

  await f.nodes.get('app-assist-dismiss').onclick(); await flush(); await flush();
  assert.equal(f.controls.panel, 'desk');
  assert.equal(f.nodes.get('desk-name').textContent, '守望猫 · 小太阳');
  assert.equal(f.nodes.get('desk-avatar').hidden, true, 'no avatar bytes means the name stands alone');
  assert.equal(f.nodes.get('desk-text').textContent, '鲸鲸那三格，照他的头像画就行。');
  assert.equal(f.nodes.get('desk-title').textContent, '六猫岛 · 单采肖像参考', 'without a picture the title says what 打开 opens');
  assert.equal(f.nodes.get('desk-open').textContent, '打开');
  f.tick(); await flush();
  assert.deepEqual(f.calls.filter(call => Array.isArray(call) && call[0] === 'desk-settle'),
    [['desk-settle', 'fixture-desk-a', 'delivery-1', 'shown', undefined]]);

  await f.nodes.get('desk-dismiss').onclick(); await flush();
  assert.deepEqual(f.calls.filter(call => Array.isArray(call) && call[0] === 'desk-settle').at(-1),
    ['desk-settle', 'fixture-desk-a', 'delivery-1', 'dismiss', undefined]);
  assert.equal(f.controls.panel, 'none');
});

test('a scroll for older history waits for an active latest read and uses its current cursor once', async () => {
  const f = fixture(); await flush();
  f.history(async () => historyPage([historyRow('m2')], {
    hasMoreOlder: true, olderCursor: 'history.before-old',
  }));
  f.tick(); await flush();
  f.action('history'); await f.controls.show('chat'); await flush();

  let resolveLatest;
  const latest = new Promise(resolve => { resolveLatest = resolve; });
  f.history(options => options.before === undefined
    ? latest
    : Promise.resolve(historyPage([historyRow('m1')])));
  const readStart = f.historyReads.length;
  f.tick(); await Promise.resolve();

  const transcript = f.nodes.get('chat-transcript');
  transcript.scrollHeight = 400;
  transcript.clientHeight = 100;
  transcript.scrollTop = 0;
  transcript.listeners.scroll();
  transcript.listeners.scroll();
  transcript.listeners.scroll();
  assert.deepEqual(f.historyReads.slice(readStart), [{}], 'older reads stay serialized behind the latest page');

  resolveLatest(historyPage([historyRow('m2'), historyRow('m3')], {
    hasMoreOlder: true, olderCursor: 'history.before-current',
  }));
  await flush(); await flush();

  assert.deepEqual(f.historyReads.slice(readStart), [{}, { before: 'history.before-current' }],
    'repeated scroll events preserve one intent and re-read the cursor after latest settles');
  assert.deepEqual(transcript.children.map(row => row.dataset.messageId), ['m1', 'm2', 'm3']);
});

test('an upward wheel at the exact top reads one older page when the transcript cannot scroll further', async () => {
  const f = fixture(); await flush();
  f.history(options => options.before === undefined
    ? Promise.resolve(historyPage([historyRow('m2')], {
      hasMoreOlder: true, olderCursor: 'history.before-m2',
    }))
    : Promise.resolve(historyPage([historyRow('m1')])));
  f.action('history'); await f.controls.show('chat'); await flush();

  const transcript = f.nodes.get('chat-transcript');
  transcript.scrollHeight = transcript.clientHeight;
  transcript.scrollTop = 0;
  const readStart = f.historyReads.length;
  transcript.listeners.wheel({ deltaY: -200_000 });
  await flush();

  assert.deepEqual(f.historyReads.slice(readStart), [{ before: 'history.before-m2' }]);
  assert.deepEqual(transcript.children.map(row => row.dataset.messageId), ['m1', 'm2']);
});

test('a queued older read cannot reuse a cursor after latest history becomes stale or loses permission', async t => {
  for (const scenario of ['stale', 'permission_required']) await t.test(scenario, async () => {
    const f = fixture(); await flush();
    f.history(async () => historyPage([historyRow('m2')], {
      hasMoreOlder: true, olderCursor: 'history.before-old',
    }));
    f.tick(); await flush();
    f.action('history'); await f.controls.show('chat'); await flush();

    let settleLatest;
    f.history(options => {
      if (options.before !== undefined) throw new Error(`reused stale cursor: ${options.before}`);
      return new Promise((resolve, reject) => { settleLatest = scenario === 'stale'
        ? () => resolve(historyPage([], { status: 'stale' }))
        : () => reject(Object.assign(new Error('permission revoked'), { code: 'permission_required' })); });
    });
    const readStart = f.historyReads.length;
    f.tick(); await Promise.resolve();
    const transcript = f.nodes.get('chat-transcript');
    transcript.scrollHeight = 400;
    transcript.clientHeight = 100;
    transcript.scrollTop = 0;
    transcript.listeners.scroll();
    settleLatest();
    await flush(); await flush();
    transcript.listeners.scroll();
    await flush();

    assert.equal(f.historyReads.slice(readStart).filter(options => options.before !== undefined).length, 0);
  });
});

test('native history renders the saved companion separately from the real message author', async () => {
  const f = fixture();
  f.history(async () => ({ threadTitle: '猫猫球 · 伴随对话', messages: [{
    id: 'identity-history', role: 'assistant', text: '查到了', name: '砚砚',
    companionIdentity: {
      v: 1, name: '猫猫球',
      partner: { catId: 'fable-5', displayName: '宪宪', skin: 'xianxian-codex' },
      live: { catId: 'codex-sol', displayName: '砚砚', transport: 'gpt_live_v3', verifiedModel: null },
      deep: { catId: 'fable-5', displayName: '宪宪', verifiedModel: null },
    },
  }], hasMore: false }));
  await flush(); f.tick(); await flush();
  const row = f.nodes.get('chat-transcript').children[0];
  assert.equal(row.dataset.author, '砚砚');
  assert.equal(row.dataset.companion, '当时由宪宪陪伴');
  assert.match(row.dataset.companionLive, /Live 快端：砚砚/u);
  assert.match(row.dataset.companionDeep, /深思端：宪宪/u);
});

test('idle writing uses the compact composer and an unconfirmed retry keeps the same client identity', async () => {
  const f = fixture(); await flush();
  let attempts = 0;
  f.text(async (_text, clientMessageId) => {
    if (++attempts === 1) return { kind: 'delivery', v: 2, delivery: 'unconfirmed', clientMessageId,
      messageId: null, callId: null };
    return { kind: 'delivery', v: 2, delivery: 'accepted', clientMessageId,
      messageId: 'message-fixture', callId: null };
  });
  f.action('write'); await f.controls.show('chat'); await flush();
  assert.equal(f.nodes.get('chat').dataset.replyMode, 'compose');
  assert.equal(f.nodes.get('compose').hidden, false);
  assert.equal(f.nodes.get('chat-transcript').hidden, true);

  f.nodes.get('message').value = '把刚才那一步再讲慢一点';
  await f.nodes.get('compose').onsubmit({ preventDefault() {} });
  assert.equal(f.nodes.get('chat-status').textContent, '发送结果未确认');
  assert.equal(f.nodes.get('message').value, '把刚才那一步再讲慢一点');
  f.nodes.get('reply-retry').onclick(); await flush();

  const submissions = f.calls.filter(call => Array.isArray(call) && call[0] === 'text');
  assert.equal(submissions.length, 2);
  assert.equal(submissions[0][2], submissions[1][2]);
  assert.equal(f.nodes.get('reply-sent').hidden, false);
  assert.equal(f.nodes.get('reply-sent-status').textContent, '已发送');
});

test('dismissing history does not make the explicit write action reopen history', async () => {
  const f = fixture(); await flush();
  f.action('history'); await f.controls.show('chat'); await flush();
  assert.equal(f.nodes.get('chat').dataset.replyMode, 'history');
  f.controls.dismiss(); await flush();

  f.action('write'); await f.controls.show('chat'); await flush();
  assert.equal(f.nodes.get('chat').dataset.replyMode, 'compose');
  assert.equal(f.nodes.get('compose').hidden, false);
  assert.equal(f.nodes.get('chat-transcript').hidden, true);
});

test('explicit writing can leave a terminal sent envelope without losing accepted truth', async () => {
  const f = fixture(); await flush();
  f.action('write'); await f.controls.show('chat');
  f.nodes.get('message').value = '第一封';
  await f.nodes.get('compose').onsubmit({ preventDefault() {} });
  await flush();
  const submission = f.calls.find(call => Array.isArray(call) && call[0] === 'text');
  const inputMessageId = `message-${submission[2]}`;
  f.history(async () => ({
    kind: 'conversation', v: 2, status: 'available', threadTitle: '猫猫球 · 伴随对话',
    messages: [{ id: 'failed-reply', role: 'assistant', name: '宪宪', text: '',
      inputMessageIds: [inputMessageId], responsePhase: 'failed',
      body: { revision: 'failed-reply:1', complete: true, continuation: null } }],
    hasMoreOlder: false, olderCursor: null,
  }));
  f.tick(); await flush();
  assert.equal(f.nodes.get('reply-sent-status').textContent, '回复失败');

  f.controls.dismiss(); await flush();
  f.action('write'); await f.controls.show('chat'); await flush();
  assert.equal(f.nodes.get('chat').dataset.replyMode, 'compose');
  assert.equal(f.nodes.get('compose').hidden, false);
});

test('the real surface waits for completed provenance and full body before starting reply presentation', async () => {
  const f = fixture(); await flush();
  f.action('write'); await f.controls.show('chat');
  f.nodes.get('message').value = '请完整解释';
  await f.nodes.get('compose').onsubmit({ preventDefault() {} });
  await flush();
  const submission = f.calls.find(call => Array.isArray(call) && call[0] === 'text');
  const inputMessageId = `message-${submission[2]}`;

  f.history(async () => ({
    kind: 'conversation', v: 2, status: 'available', threadTitle: '猫猫球 · 伴随对话',
    messages: [{ id: 'reply-a', role: 'assistant', name: '宪宪', text: '仍在生成的草稿',
      inputMessageIds: [inputMessageId], responsePhase: 'processing',
      body: { revision: 'draft-a', complete: true, continuation: null } }],
    hasMoreOlder: false, olderCursor: null,
  }));
  f.tick(); await flush();
  assert.equal(f.nodes.get('chat-transcript').children[0]?.dataset.messageId, 'reply-a');
  assert.equal(f.nodes.get('reply-sent').hidden, false);
  assert.equal(f.nodes.get('reply-sent-status').textContent, '正在回复');
  assert.equal(f.nodes.get('reply-card').hidden, true);

  f.body(async continuation => ({
    kind: 'conversation-body', v: 2, status: 'available', messageId: 'reply-a', text: '第二段。',
    body: { revision: 'final-a', complete: true, continuation: null },
  }));
  f.history(async () => ({
    kind: 'conversation', v: 2, status: 'available', threadTitle: '猫猫球 · 伴随对话',
    messages: [{ id: 'reply-a', role: 'assistant', name: '宪宪', text: '完整回答第一段。',
      inputMessageIds: [inputMessageId], responsePhase: 'completed',
      body: { revision: 'final-a', complete: false, continuation: 'body.final-a.1' } }],
    hasMoreOlder: false, olderCursor: null,
  }));
  f.tick(); await flush(); await flush();

  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'body-read' && call[1] === 'body.final-a.1'));
  assert.equal(f.nodes.get('reply-card').hidden, false);
  assert.equal(f.nodes.get('reply-body').textContent, '完整回答第一段。第二段。');
  assert.equal(f.nodes.get('reply-body-status').textContent, '');
  assert.equal(f.nodes.get('reply-retain').hidden, false);
  f.nodes.get('reply-retain').onclick();
  assert.equal(f.nodes.get('reply-close').hidden, false);
});

test('voice keeps a persistent call bar and only call-scoped messages while history stays closed', async () => {
  const f = fixture(); await flush(); f.start(); await flush(); f.tick(); await flush();
  assert.equal(f.controls.panel, 'actions');
  assert.equal(f.nodes.get('call-bubble-first').textContent, 'It is like an assistant.');
  f.voice({ type: 'transcript', callId: CALL_A, role: 'assistant', text: '正在查', itemId: 'output-live' });
  assert.equal(f.nodes.get('call-bubble-second').textContent, '正在查');
  assert.match(f.nodes.get('call-state').textContent, /通话中/u);
  assert.equal(f.nodes.get('call-mic-state').textContent, '麦克风已开启');
  assert.ok(!f.calls.includes('stop'));
});

test('recovering is a first-class call state and recovery restores the live status', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.voice({ type: 'recovering', callId: CALL_A });
  assert.equal(f.nodes.get('call-state').textContent, '连接不稳定');
  assert.equal(f.nodes.get('call-mic-state').textContent, '正在等待原连接恢复 · 麦克风已开启');
  assert.equal(f.nodes.get('actions').dataset.connectionState, 'recovering');
  assert.match(f.nodes.get('status').textContent, /恢复后通话继续，无需重新连接/u);

  f.voice({ type: 'recovered', callId: CALL_A });
  assert.equal(f.nodes.get('call-state').textContent, '通话中');
  assert.equal(f.nodes.get('call-mic-state').textContent, '麦克风已开启');
  assert.equal(f.nodes.get('actions').dataset.connectionState, 'connected');
});

test('the visible work label comes from the bounded native work source', async () => {
  const f = fixture(); await flush();
  f.identity({ phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 1, active: [{
      eventId: 'work-1', taskId: 'task-1', kind: 'workspace_dispatch', startedAt: Date.now(),
      expiresAt: Date.now() + 10_000,
    }], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' } });
  f.tick(); await flush();
  assert.equal(f.nodes.get('call-work').textContent, '宪宪正在处理家里的事务');

  f.identity({ phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 2, active: [{
      eventId: 'work-2', taskId: 'task-2', kind: 'screen_read', startedAt: Date.now(),
      expiresAt: Date.now() + 10_000,
    }], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' } });
  f.tick(); await flush();
  assert.equal(f.nodes.get('call-work').textContent, '宪宪正在查看共享画面');
});

test('an authoritative empty native-work snapshot suppresses the legacy activity fallback', async () => {
  const f = fixture(); await flush();
  f.identity({ phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'tool_running', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 3, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' } });
  f.tick(); await flush();
  assert.equal(f.nodes.get('call-work').hidden, true);
  assert.equal(f.nodes.get('call-work').textContent, '');
});

test('meeting truth is read-only and visible in every active call context while idle stays hidden', async () => {
  const f = fixture();
  f.identity({
    phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    meeting: { kind: 'running', sharing: false, paused: false, sourceLabel: 'A very long verified meeting application name' },
    nativeWork: { scopeId: '0123456789abcdef', revision: 0, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
  });
  await flush(); f.tick(); await flush();
  for (const prefix of ['call', 'menu-call', 'chat-call', 'transcript-call', 'settings-call']) {
    assert.equal(f.nodes.get(`${prefix}-meeting`).hidden, true,
      `${prefix} cannot become a global recording indicator outside a companion call`);
  }
  f.start(); await flush();

  for (const prefix of ['call', 'menu-call', 'chat-call', 'transcript-call', 'settings-call']) {
    assert.equal(f.nodes.get(`${prefix}-meeting`).hidden, false, prefix);
    assert.equal(f.nodes.get(`${prefix}-meeting-label`).textContent, '会议记录中 · 未接入通话', prefix);
    assert.equal(f.nodes.get(`${prefix}-meeting-source`).textContent, ' · A very long verified meeting application name', prefix);
    assert.equal(f.nodes.get(`${prefix}-meeting`).dataset.tone, 'active', prefix);
  }

  f.identity({
    phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    meeting: { kind: 'unconfirmed', sharing: false, paused: false, sourceLabel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 1, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
  });
  f.tick(); await flush();
  assert.equal(f.nodes.get('call-meeting-label').textContent, '会议记录状态未确认');
  assert.equal(f.nodes.get('call-meeting').dataset.tone, 'warning');
  assert.equal(f.nodes.get('call-meeting').hidden, false);

  f.identity({
    phase: 'talking', displayName: '宪宪', skin: 'xianxian-codex', behaviorEnabled: true,
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    meeting: { kind: 'idle', sharing: false, paused: false, sourceLabel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 2, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
  });
  f.tick(); await flush();
  for (const prefix of ['call', 'menu-call', 'chat-call', 'transcript-call', 'settings-call']) {
    assert.equal(f.nodes.get(`${prefix}-meeting`).hidden, true, prefix);
  }
});

test('sharing keeps the exact target visible in the call bar and settings header', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.share({ sharing: true, pending: false, label: 'Blender' });

  assert.equal(f.nodes.get('call-share-context').hidden, false);
  assert.equal(f.nodes.get('call-share-target').textContent, '共享中：Blender');
  assert.equal(f.nodes.get('menu-call-share.label').textContent, '停止共享');
  assert.equal(f.nodes.get('menu-share-context').hidden, false);
  assert.equal(f.nodes.get('menu-share-target').textContent, '共享中：Blender');
  assert.equal(f.nodes.get('settings-share-context').hidden, false);
  assert.equal(f.nodes.get('settings-share-target').textContent, '共享中：Blender');
  assert.equal(f.nodes.get('settings-share.label').textContent, '停止共享');
});

test('Host-bound call transcript polls only while active and merges typed receipts by durable id', async () => {
  const f = fixture();
  await flush();
  f.tick(); await flush();
  assert.equal(f.calls.filter(call => call === 'transcript-read').length, 0);

  f.start(); await flush();
  f.tick(); await flush();
  assert.equal(f.calls.filter(call => call === 'transcript-read').length, 1);
  assert.equal(f.nodes.get('call-transcript-log').children[0].dataset.messageId, 'voice-1');

  f.voice({ type: 'transcript', callId: CALL_B, role: 'assistant', text: 'late old call', itemId: 'old-output' });
  f.voice({ type: 'transcript', callId: CALL_A, role: 'assistant', text: '当前实时', itemId: 'current-output' });
  assert.deepEqual(f.nodes.get('call-transcript-log').children.map(row => row.textContent), ['It is like an assistant.', '当前实时']);

  f.nodes.get('call-message').value = '哪个 API？';
  await f.nodes.get('call-compose').onsubmit({ preventDefault() {} });
  const typed = f.nodes.get('call-transcript-log').children.find(row => row.dataset.source === 'typed');
  const textCall = f.calls.find(call => Array.isArray(call) && call[0] === 'text');
  assert.equal(typed.dataset.messageId, `message-${textCall[2]}`);
  assert.equal(typed.textContent, '哪个 API？');

  f.action('stop'); await flush();
  const reads = f.calls.filter(call => call === 'transcript-read').length;
  f.tick(); await flush();
  assert.equal(f.calls.filter(call => call === 'transcript-read').length, reads);
});

test('opening and dismissing another panel during voice returns to the persistent call bar', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  await f.controls.show('chat'); await flush();
  assert.equal(f.controls.panel, 'chat');
  f.controls.dismiss(); await flush();
  assert.equal(f.controls.panel, 'actions');
});

test('folding call chat keeps media live and counts only later stable transcript rows', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  await f.controls.show('chat'); f.tick(); await flush();
  f.controls.dismiss(); await flush();
  assert.equal(f.controls.panel, 'actions');
  f.transcript(async () => ({
    kind: 'transcript', scope: { callId: CALL_A, realtimeSessionId: 'rtc-a' }, hasMore: false,
    rows: [
      { messageId: 'voice-3', role: 'user', text: '收起后自己说的话', source: {
        kind: 'voice', nativeThreadId: 'thread-native', realtimeSessionId: 'rtc-a', nativeItemId: 'input-3',
      } },
      { messageId: 'typed-4', role: 'user', text: '收起后自己打的字', source: {
        kind: 'typed', clientMessageId: 'typed-client-4', callId: CALL_A,
      } },
      { messageId: 'voice-5', role: 'assistant', text: '猫的新消息', source: {
        kind: 'voice', nativeThreadId: 'thread-native', realtimeSessionId: 'rtc-a', nativeItemId: 'output-5',
      } },
    ],
  }));
  f.tick(); await flush();
  assert.equal(f.nodes.get('call-chat-unread').textContent, '1');
  assert.equal(f.nodes.get('call-chat-unread').hidden, false);
  assert.ok(!f.calls.includes('stop')); assert.ok(!f.calls.includes('close'));
  await f.controls.show('chat'); await flush();
  assert.equal(f.nodes.get('call-chat-unread')?.hidden ?? true, true);
});

test('chat opened outside a call cannot arm unread for the next call', async () => {
  const f = fixture(); await flush();
  await f.controls.show('chat'); await flush();
  f.controls.dismiss(); await flush();
  f.start(); await flush();
  f.transcript(async () => ({
    kind: 'transcript', scope: { callId: CALL_A, realtimeSessionId: 'rtc-a' }, hasMore: false,
    rows: [{ messageId: 'voice-next-call', role: 'assistant', text: 'next call', source: {
      kind: 'voice', nativeThreadId: 'thread-native', realtimeSessionId: 'rtc-a',
      nativeItemId: 'output-next-call',
    } }],
  }));
  f.tick(); await flush();
  assert.equal(f.nodes.get('call-chat-unread')?.hidden ?? true, true);
});

test('the card preserves call controls and distinguishes hangup from hide', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  await f.controls.show('menu'); await flush();
  assert.equal(f.nodes.get('name-card-actions').hidden, true);
  assert.equal(f.nodes.get('menu-call-context').hidden, false);
  assert.equal(f.nodes.get('menu-hide-label').textContent, '结束通话并隐藏');
  assert.ok(!f.calls.includes('stop'));
  f.action('stop'); await flush();
  assert.ok(f.calls.includes('stop'));
});

test('one-click compact size writes the canonical Host setting and offers restore', async () => {
  const f = fixture(); await flush();
  assert.equal(f.nodes.get('menu-size-toggle.label').textContent, '缩小');
  f.action('size-toggle'); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'ballSize' && call[2] === 43));
  assert.equal(f.nodes.get('menu-size-toggle.label').textContent, '放大');
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '43');
  f.action('size-toggle'); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'ballSize' && call[2] === 72));
  assert.equal(f.nodes.get('menu-size-toggle.label').textContent, '缩小');
});

test('settings-invalidated re-reads saved settings and applies them where the panel stands, never touching the call', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  const panel = f.controls.panel;
  const saved = { kind: 'settings', status: 'available', values: {
    dutyCatProfileId: 'fable-5', skin: 'yanyan-codex', ballSize: 96, behaviorEnabled: false, appAssistEnabled: false,
    proactivePolicy: 'quiet-badge', personaTone: '温暖、简短、不啰嗦', householdReadsAllowed: true,
  }, companions: [{ catProfileId: 'fable-5', displayName: '宪宪', available: true }], selectedCompanionStatus: 'available' };
  f.settingsRead(async () => saved);
  const before = f.calls.length;
  f.receive({ kind: 'settings-invalidated' }); await flush();
  assert.deepEqual(f.calls.slice(before), ['settings-read'], 'one settings.read: no write, no call command');
  assert.equal(f.controls.panel, panel, 'the panel stays closed');
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '96');
  assert.equal(f.nodes.get('menu-size-toggle.label').textContent, '缩小');
  assert.deepEqual(f.motionCalls.filter(call => typeof call === 'object' && 'skin' in call).at(-1), { skin: 'yanyan-codex' });
  assert.deepEqual(f.motionCalls.filter(call => typeof call === 'object' && 'behaviorEnabled' in call).at(-1), { behaviorEnabled: false });

  await f.controls.show('settings'); await flush();
  f.nodes.get('settings-look-open').onclick();
  f.nodes.get('settings-skin-xianxian-codex').onclick(); await flush();
  assert.equal(f.nodes.get('settings-notice').textContent, '外观已保存');
  f.settingsRead(async () => ({ ...saved, values: { ...saved.values, skin: 'xianxian-codex', ballSize: 43 } }));
  const open = f.calls.length;
  f.receive({ kind: 'settings-invalidated' }); await flush();
  assert.deepEqual(f.calls.slice(open), ['settings-read']);
  assert.equal(f.controls.panel, 'settings', 'an open panel stays open');
  assert.equal(f.nodes.get('settings-page-look').hidden, false, 'on the same page');
  assert.equal(f.nodes.get('settings-notice').textContent, '外观已保存', 'the save notice stays');
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '43');
  assert.equal(f.nodes.get('settings-size').value, '43');
  assert.equal(f.nodes.get('settings-loading').hidden, true, 'no loading line for the automatic read');

  f.settingsRead(async () => { throw new Error('read failed'); });
  f.receive({ kind: 'settings-invalidated' }); await flush();
  assert.equal(f.controls.panel, 'settings');
  assert.equal(f.nodes.get('settings-page-look').hidden, false, 'a failed automatic read keeps the page');
  assert.equal(f.nodes.get('settings-page-unavailable').hidden, true, 'not 设置暂时读不到');
  assert.equal(f.nodes.get('settings-notice').textContent, '外观已保存');
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '43', 'the last values stay');
  // The Host recovers; with no second notice the pending read comes back after its 1 s backoff.
  const recovered = f.calls.length;
  f.settingsRead(async () => ({ ...saved, values: { ...saved.values, skin: 'xianxian-codex', ballSize: 120 } }));
  await new Promise(resolve => setTimeout(resolve, 1100)); await flush();
  assert.deepEqual(f.calls.slice(recovered), ['settings-read']);
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '120');
  assert.equal(f.nodes.get('settings-page-look').hidden, false);
  assert.equal(f.nodes.get('settings-notice').textContent, '外观已保存');
});

test('settings-invalidated keeps a persona tone being typed and still applies every other new value', async () => {
  const f = fixture(); await flush();
  await f.controls.show('settings'); await flush();
  f.nodes.get('settings-partner-open').onclick();
  const tone = f.nodes.get('settings-tone');
  tone.value = '想保留这段还没写完的话'; tone.oninput({ target: tone });
  f.settingsRead(async () => ({ kind: 'settings', status: 'available', values: {
    dutyCatProfileId: 'fable-5', skin: 'xianxian-codex', ballSize: 96, behaviorEnabled: true, appAssistEnabled: false,
    proactivePolicy: 'quiet-badge', personaTone: '别处改过的基调', householdReadsAllowed: true,
  }, companions: [{ catProfileId: 'fable-5', displayName: '宪宪', available: true }], selectedCompanionStatus: 'available' }));
  const before = f.calls.length;
  f.receive({ kind: 'settings-invalidated' }); await flush();
  assert.equal(tone.value, '想保留这段还没写完的话', 'the draft is kept, even though the tone changed elsewhere');
  assert.equal(f.nodes.get('settings-tone-count').textContent, '11 / 200');
  assert.equal(f.nodes.get('settings-page-partner').hidden, false, 'on the same page');
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '96', 'the new size still applies');
  assert.equal(f.nodes.get('settings-size').value, '96');
  assert.deepEqual(f.calls.slice(before), ['settings-read'], 'no write, no call command');
  tone.onchange({ target: tone }); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'personaTone' && call[2] === '想保留这段还没写完的话'), 'their own commit decides');

  // A size slider in the hand keeps its thumb; the cat still takes the newest saved size.
  f.nodes.get('settings-look-open').onclick();
  const size = f.nodes.get('settings-size');
  size.setPointerCapture = () => {};
  const tick = () => new Promise(resolve => setTimeout(resolve, 0)).then(flush);
  const sizeWrites = () => f.calls.filter(call => Array.isArray(call) && call[0] === 'settings-update' && call[1] === 'ballSize');
  const hostSize = ballSize => f.settingsRead(async () => ({ kind: 'settings', status: 'available', values: {
    dutyCatProfileId: 'fable-5', skin: 'xianxian-codex', ballSize, behaviorEnabled: true, appAssistEnabled: false,
    proactivePolicy: 'quiet-badge', personaTone: '想保留这段还没写完的话', householdReadsAllowed: true,
  }, companions: [{ catProfileId: 'fable-5', displayName: '宪宪', available: true }], selectedCompanionStatus: 'available' }));
  hostSize(120); f.receive({ kind: 'settings-invalidated' }); await flush();
  assert.equal(size.value, '120');

  size.onpointerdown({ pointerId: 1 });
  size.value = '150'; size.oninput();
  hostSize(96); f.receive({ kind: 'settings-invalidated' }); await flush();
  assert.equal(size.value, '150', 'the thumb stays in the hand');
  assert.equal(f.nodes.get('anchor').dataset.ballSize, '96', 'the cat takes the newest saved size');
  size.onpointerup(); await tick();
  assert.deepEqual(sizeWrites().map(call => call[2]), [150], 'released with no change event: committed once');

  size.onpointerdown({ pointerId: 1 });
  size.value = '60'; size.oninput(); size.onchange({ target: size });
  size.onpointerup(); size.onlostpointercapture(); await tick();
  assert.deepEqual(sizeWrites().map(call => call[2]), [150, 60], 'a change event and the release commit it once');

  hostSize(96);
  size.onpointerdown({ pointerId: 1 });
  f.receive({ kind: 'settings-invalidated' }); await flush();
  size.onpointerup(); await tick();
  assert.equal(sizeWrites().length, 2, 'pressed and released without moving: nothing is written');
  assert.equal(size.value, '96', 'the slider shows the newest saved size');

  hostSize(110);
  size.onpointerdown({ pointerId: 1 });
  size.value = '170'; size.oninput();
  f.receive({ kind: 'settings-invalidated' }); await flush();
  size.onpointercancel(); await tick();
  assert.equal(sizeWrites().length, 2, 'a cancelled gesture writes nothing');
  assert.equal(size.value, '110');

  // The panel closes under a held slider: Chromium fires change, then blur and lost capture, and no pointerup.
  size.onpointerdown({ pointerId: 1 });
  size.value = '150'; size.oninput();
  hostSize(100); f.receive({ kind: 'settings-invalidated' }); await flush();
  size.onchange({ target: size }); size.onblur(); size.onlostpointercapture(); await tick();
  assert.equal(sizeWrites().length, 2, 'a change inside the gesture is not a choice');
  assert.equal(size.value, '100', 'the slider shows the newest saved size');
  size.onpointerdown({ pointerId: 1 }); size.value = '130'; size.oninput();
  await f.controls.show('none'); await f.controls.show('settings'); await flush();
  assert.equal(size.value, '100', 'a gesture the closing panel left open does not survive a reopen');
  size.value = '101'; size.onchange({ target: size }); await flush();
  assert.deepEqual(sizeWrites().map(call => call[2]), [150, 60, 101], 'a keyboard step still commits at once');
});

test('the card renders bounded partial work truth and opens only its opaque entry', async () => {
  const f = fixture(); await flush();
  f.work(async () => ({
    kind: 'work', v: 1, status: 'partial', observedAt: 1,
    scope: { kind: 'current-project', label: 'Cat Café' },
    coverage: [
      { source: 'tasks', status: 'available' }, { source: 'messages', status: 'available' },
      { source: 'artifacts', status: 'partial' },
    ],
    active: [{ entryRef: 'work-one', title: '桌面猫中断后的恢复', actor: null, activity: 'working',
      taskId: 'task-1', homeThreadId: 'thread-1', sourceRef: 'task:task-1', updatedAt: 1 }],
    recentDeliveries: [{ entryRef: 'delivery-one', title: '主页北极星稿 1.6', taskId: null,
      homeThreadId: 'thread-1', sourceRef: 'thread:thread-1#message-1', deliveredAt: 1,
      artifact: { artifactId: 'artifact-1', version: '1.6', versionState: 'current' } }],
  }));
  await f.controls.show('menu'); await flush();
  assert.equal(f.nodes.get('work-overview').hidden, false);
  assert.equal(f.nodes.get('work-active-list').children[0].children[0].textContent, '桌面猫中断后的恢复');
  assert.equal(f.nodes.get('work-active-list').children[0].children[1].textContent, '正在工作');
  assert.equal(f.nodes.get('work-notice').textContent, '仅部分读取');
  await f.nodes.get('work-active-list').children[0].onclick();
  assert.ok(f.calls.includes('work-open:work-one'));
  assert.equal(f.nodes.get('work-notice').textContent, '已打开原处');
});

test('visible transcript return restores the same call bar from compact and expanded subtitles', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.share({ sharing: true, pending: false, label: 'Blender' });
  f.nodes.get('call-message').value = '不要丢掉这段草稿';

  for (const expanded of [false, true]) {
    await f.controls.show('transcript'); await flush();
    f.nodes.get('transcript').dataset.expanded = String(expanded);
    const mediaBefore = f.calls.filter(call => call === 'stop' || call === 'close'
      || (Array.isArray(call) && call[0] === 'microphone'));

    f.action('transcript-return'); await flush();

    assert.equal(f.controls.panel, 'actions', `expanded=${expanded}`);
    assert.equal(f.nodes.get('call-state').textContent, '通话中');
    assert.equal(f.nodes.get('call-mic-state').textContent, '麦克风已开启');
    assert.equal(f.nodes.get('call-share-target').textContent, '共享中：Blender');
    assert.equal(f.nodes.get('call-message').value, '不要丢掉这段草稿');
    assert.deepEqual(f.calls.filter(call => call === 'stop' || call === 'close'
      || (Array.isArray(call) && call[0] === 'microphone')), mediaBefore);
  }
});

test('microphone icons follow mute truth and hangup closes the call-only transcript panel', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  assert.equal(f.nodes.get('mic-icon').attributes.href, '#i-mic');
  assert.equal(f.nodes.get('transcript-mic-icon').attributes.href, '#i-mic');
  f.action('mute');
  assert.equal(f.nodes.get('mic-icon').attributes.href, '#i-mic-off');
  assert.equal(f.nodes.get('transcript-mic-icon').attributes.href, '#i-mic-off');
  await f.controls.show('transcript'); await flush();
  f.action('stop'); await flush();
  assert.equal(f.controls.panel, 'menu');
});

test('cat-side settings read Host truth, save one field, and confirm call-sensitive changes', async () => {
  const f = fixture(); await flush();
  assert.ok(f.calls.includes('settings-read'));
  await f.controls.show('settings'); await flush();
  assert.equal(f.controls.panel, 'settings');
  assert.equal(f.nodes.get('settings-partner-value').textContent, '宪宪');
  assert.equal(f.nodes.get('settings-behavior').attributes['aria-checked'], 'true');
  assert.equal(f.nodes.get('settings-app-assist').attributes['aria-checked'], 'false');
  assert.equal(f.nodes.get('settings-tone-count').textContent, '9 / 200');

  await f.nodes.get('settings-behavior').onclick(); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'behaviorEnabled' && call[2] === false));
  assert.equal(f.nodes.get('settings-behavior').attributes['aria-checked'], 'false');

  await f.nodes.get('settings-app-assist').onclick(); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'appAssistEnabled' && call[2] === true));
  assert.equal(f.nodes.get('settings-app-assist').attributes['aria-checked'], 'true');

  f.start(); await flush();
  await f.controls.show('settings'); await flush();
  const updates = f.calls.filter(call => Array.isArray(call) && call[0] === 'settings-update').length;
  f.nodes.get('settings-documents').onclick(); await flush();
  assert.equal(f.nodes.get('settings-page-confirm').hidden, false);
  assert.equal(f.calls.filter(call => Array.isArray(call) && call[0] === 'settings-update').length, updates);
  await f.nodes.get('settings-confirm-apply').onclick(); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'householdReadsAllowed' && call[2] === false));
});

test('settings distinguish stop-then-save failure from an unknown settlement', async () => {
  const stopped = fixture(); await flush(); stopped.start(); await flush();
  await stopped.controls.show('settings'); await flush();
  stopped.settingsUpdate(async (field) => ({
    kind: 'settings-update', field, outcome: 'rejected', callStatus: 'stopped', reason: 'save_failed',
  }));
  stopped.nodes.get('settings-documents').onclick(); await flush();
  await stopped.nodes.get('settings-confirm-apply').onclick(); await flush();
  assert.equal(stopped.nodes.get('settings-notice').textContent, '通话已结束，资料查询未更改');
  assert.equal(stopped.nodes.get('settings-retry').hidden, false);
  assert.equal(stopped.controls.panel, 'settings');
  assert.equal(stopped.nodes.get('begin.label').textContent, '语音通话');
  assert.equal(stopped.motionCalls.includes('failed'), false);
  stopped.receive({ kind: 'media-stopped', reason: 'revoked' }); await flush();
  assert.equal(stopped.controls.panel, 'settings');
  assert.equal(stopped.motionCalls.includes('failed'), false);

  const uncertain = fixture(); await flush();
  await uncertain.controls.show('settings'); await flush();
  uncertain.settingsUpdate(async () => { throw new Error('reply lost'); });
  uncertain.settingsRead(async () => { throw new Error('readback unavailable'); });
  uncertain.nodes.get('settings-behavior').onclick(); await flush();
  assert.equal(uncertain.nodes.get('settings-notice').textContent, '自主活动的保存结果未确认');
  assert.equal(uncertain.nodes.get('settings-behavior').dataset.settlement, 'unconfirmed');
  assert.equal(uncertain.nodes.get('settings-reread').hidden, false);
});

test('a call-sensitive retry uses confirmation and the authorised stop handshake', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  await f.controls.show('settings'); await flush();
  f.settingsUpdate(async field => ({ kind: 'settings-update', field, outcome: 'rejected',
    callStatus: 'stop_failed', reason: 'call_stop_failed' }));
  f.nodes.get('settings-documents').onclick(); await flush();
  await f.nodes.get('settings-confirm-apply').onclick(); await flush();
  const before = f.calls.filter(call => Array.isArray(call) && call[0] === 'settings-update').length;

  f.nodes.get('settings-retry').onclick(); await flush();
  assert.equal(f.nodes.get('settings-page-confirm').hidden, false);
  assert.equal(f.calls.filter(call => Array.isArray(call) && call[0] === 'settings-update').length, before);
  f.settingsUpdate(async field => ({ kind: 'settings-update', field, outcome: 'saved',
    callStatus: 'stopped', applies: 'now' }));
  const confirming = f.nodes.get('settings-confirm-apply').onclick(); await flush();
  f.receive({ kind: 'media-stopped', reason: 'revoked' }); await flush();
  await confirming; await flush();
  assert.equal(f.controls.panel, 'settings');
  assert.equal(f.motionCalls.includes('failed'), false);
  assert.match(f.nodes.get('settings-notice').textContent, /通话已结束，资料查询已保存/u);
});

test('settings keep one-line tone input and mark uncertain subpage values in place', async () => {
  const f = fixture(); await flush(); await f.controls.show('settings'); await flush();
  f.nodes.get('settings-partner-open').onclick();
  const tone = f.nodes.get('settings-tone');
  tone.value = '温暖\n直接';
  tone.oninput({ target: tone });
  assert.equal(tone.value, '温暖 直接');
  let prevented = false;
  tone.onkeydown({ key: 'Enter', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  tone.onchange({ target: tone }); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'settings-update'
    && call[1] === 'personaTone' && call[2] === '温暖 直接'));

  f.settingsUpdate(async () => { throw new Error('reply lost'); });
  f.settingsRead(async () => { throw new Error('readback unavailable'); });
  f.nodes.get('settings-look-open').onclick();
  const size = f.nodes.get('settings-size');
  size.value = '120';
  size.onchange({ target: size }); await flush();
  assert.equal(f.nodes.get('settings-size-field').dataset.settlement, 'unconfirmed');
  assert.equal(f.nodes.get('settings-notice').hidden, false);
});

test('screen entry explains its scope before voice and opens the picker only after connection', async () => {
  const f = fixture(); await flush();
  f.action('share'); await flush();
  assert.match(f.nodes.get('status').textContent, /先开始语音通话/);
  assert.ok(!f.calls.includes('screen-pick'));
  f.start(); await flush();
  f.action('share'); await flush();
  assert.ok(f.calls.includes('screen-pick'));
});

test('receive-only is capability-gated and keeps microphone controls out of the episode', async () => {
  const f = fixture(); await flush();
  assert.equal(f.nodes.get('listen').hidden, true, 'an old Host has no receive-only control');
  f.identity({ phase: 'idle', displayName: '宪宪', skin: 'xianxian-codex',
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    nativeWork: { scopeId: null, revision: 0, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
    audio: { supportedModes: ['duplex', 'receive_only'], activeMode: null } });
  f.tick(); await flush();
  assert.equal(f.nodes.get('listen').hidden, false);
  f.action('listen'); await flush();
  assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === 'connect' && call[1] === 'receive_only'));
  assert.equal(f.calls.some(call => Array.isArray(call) && call[0] === 'microphone'), false);
  assert.equal(f.nodes.get('mic').hidden, true);
  assert.match(f.nodes.get('call-state').textContent, /只听中/u);
  assert.match(f.nodes.get('status').textContent, /麦克风未启用/u);
});

test('an interrupted receive-only episode keeps no-mic retry visible and primary', async () => {
  const f = fixture();
  f.identity({ phase: 'idle', displayName: '宪宪', skin: 'xianxian-codex',
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    nativeWork: { scopeId: null, revision: 0, active: [], recent: [] },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
    audio: { supportedModes: ['duplex', 'receive_only'], activeMode: null } });
  await flush(); f.tick(); await flush();
  f.action('listen'); await flush();
  f.receive({ kind: 'media-stopped', reason: 'closed' }); await flush();

  assert.equal(f.nodes.get('status').hidden, false);
  assert.match(f.nodes.get('status').textContent, /麦克风未启用.*点击只听重试/u);
  assert.equal(f.nodes.get('listen.label').textContent, '重试只听');
  assert.equal(f.nodes.get('listen').className, 'primary');
  assert.equal(f.nodes.get('begin.label').textContent, '语音通话');
  assert.equal(f.nodes.get('begin').className, '');
  assert.equal(f.controls.panel, 'menu');
});

test('history requested before a call is still displayed when it arrives during voice', async () => {
  const f = fixture(); await flush(); let resolve;
  f.history(() => new Promise(done => { resolve = done; }));
  await f.controls.show('chat'); f.start(); await flush();
  resolve({ messages: [{ id: 'late', role: 'user', text: '迟到的历史', name: '你' }] }); await flush();
  assert.equal(f.nodes.get('chat-transcript').children[0]?.textContent, '迟到的历史');
  assert.ok(!f.calls.includes('stop'));
});

test('a failed history refresh preserves existing history and live audio', async () => {
  const f = fixture(); await flush(); f.start(); await flush(); await f.controls.show('chat'); await flush();
  f.history(async () => { throw new Error('unavailable'); }); f.tick(); await flush();
  assert.equal(f.nodes.get('chat-transcript').children[0]?.textContent, '之前的对话');
  assert.match(f.nodes.get('chat-connection-status').textContent, /暂未更新/);
  assert.ok(!f.calls.includes('stop')); assert.ok(!f.calls.includes('close'));
});
test('unexpected media revocation exposes a persistent retry without clearing the draft', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.nodes.get('message').value = '还没发出去';
  f.receive({ kind: 'media-stopped', reason: 'closed' }); await flush(); f.tick(); await flush();
  assert.match(f.nodes.get('status').textContent, /中断/);
  assert.equal(f.nodes.get('begin.label').textContent, '重试语音通话');
  assert.equal(f.controls.panel, 'menu');
  assert.equal(f.nodes.get('message').value, '还没发出去');
});

test('passive decision badge and panel keep the live call while preserving unknown source state', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.decisions(async (offset, limit) => ({ kind: 'decisions', status: 'available', approvalCount: 2,
    needsMeCount: 2, otherNeedsMeCount: 1,
    approvals: [{ proposalId: 'proposal_mgf2abc12345678', sourceFeatureId: 'F221', summary: '品味提案',
      resolution: 'open', materializationState: 'not_started', linkedNeedsMe: true }],
    otherNeedsMe: [{ subjectRef: 'task:one', summary: '看看任务' }],
    page: { offset, limit, hasMoreApprovals: false, hasMoreNeedsMe: false } }));
  f.tick(); await flush();
  assert.equal(f.nodes.get('pending-count').textContent, '有待办');
  await f.controls.show('decisions'); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 2);
  assert.equal(f.nodes.get('decision-status').textContent, '已显示读取到的待办 · 暂无总数');
  assert.equal(f.nodes.get('decision-reload').textContent, '刷新');
  await f.nodes.get('decision-list').children[0].children[2].onclick();
  assert.ok(f.calls.includes('inspect:proposal_mgf2abc12345678'));
  assert.match(f.nodes.get('decision-status').textContent, /没有写回/);
  assert.ok(!f.calls.includes('stop')); assert.ok(!f.calls.includes('close'));
  f.decisions(async () => { throw new Error('source unavailable'); });
  f.nodes.get('decision-reload').onclick(); await flush();
  assert.equal(f.nodes.get('pending-count').textContent, '?');
  assert.match(f.nodes.get('decision-status').textContent, /暂不可读/);
  assert.match(f.nodes.get('decision-status').textContent, /上次读到/,
    'retained rows must be labelled stale instead of looking like the current read');
  assert.equal(f.nodes.get('decision-list').children.length, 2);
  assert.equal(f.nodes.get('decision-reload').textContent, '重试');
});

test('a partial unified inbox keeps known variants, missing-source truth, and safe navigation', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.decisions(async (offset, limit) => ({
    kind: 'decisions', version: 1, status: 'partial', observedAt: 42,
    sources: {
      approvals: { status: 'available', coverage: 'complete' },
      needsMe: { status: 'unavailable', coverage: 'unknown' },
    },
    items: [
      { variantRef: 'variant-a', kind: 'repair', summary: '修复第一处',
        navigation: { targets: ['action', 'origin'] } },
      { variantRef: 'variant-b', kind: 'repair', summary: '修复冲突版本',
        navigation: { targets: ['origin'] } },
    ],
    page: { offset, limit, scope: 'known_rows', hasMore: false },
  }));
  f.tick(); await flush();
  assert.equal(f.nodes.get('pending-count').textContent, '•');
  await f.controls.show('decisions'); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 2);
  assert.equal(f.nodes.get('decision-status').textContent, '仅部分读取 · 其余待办未能读取');
  assert.equal(f.nodes.get('decision-reload').textContent, '重试');
  await f.nodes.get('decision-list').children[0].children[2].onclick();
  assert.ok(f.calls.includes('open:variant-a:action'));
  assert.ok(!f.calls.includes('stop')); assert.ok(!f.calls.includes('close'));
});

test('known-row pagination deduplicates the same concrete variant without collapsing distinct variants', async () => {
  const f = fixture(); await flush();
  const item = variantRef => ({ variantRef, kind: 'repair', summary: variantRef, navigation: { targets: [] } });
  f.decisions(async (offset, limit) => ({
    kind: 'decisions', version: 1, status: 'partial', observedAt: 42 + offset,
    sources: {
      approvals: { status: 'available', coverage: 'complete' },
      needsMe: { status: 'unavailable', coverage: 'unknown' },
    },
    items: offset === 0
      ? Array.from({ length: limit }, (_, index) => item(`variant-${index}`))
      : [item('variant-0'), item('variant-new')],
    page: { offset, limit, scope: 'known_rows', hasMore: offset === 0 },
  }));
  await f.controls.show('decisions'); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 10);
  assert.equal(f.nodes.get('decision-more').hidden, false);
  f.nodes.get('decision-more').onclick(); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 11);
});

test('an unavailable follow-up page keeps earlier rows only as explicitly stale evidence', async () => {
  const f = fixture(); await flush();
  const item = variantRef => ({ variantRef, kind: 'repair', summary: variantRef, navigation: { targets: [] } });
  f.decisions(async (offset, limit) => offset === 0 ? ({
    kind: 'decisions', version: 1, status: 'partial', observedAt: 42,
    sources: {
      approvals: { status: 'available', coverage: 'complete' },
      needsMe: { status: 'unavailable', coverage: 'unknown' },
    },
    items: Array.from({ length: limit }, (_, index) => item(`variant-${index}`)),
    page: { offset, limit, scope: 'known_rows', hasMore: true },
  }) : ({
    kind: 'decisions', version: 1, status: 'unavailable', observedAt: 43,
    sources: {
      approvals: { status: 'unavailable', coverage: 'unknown' },
      needsMe: { status: 'unavailable', coverage: 'unknown' },
    },
    items: [], page: { offset, limit, scope: 'known_rows', hasMore: false },
  }));
  await f.controls.show('decisions'); await flush();
  f.nodes.get('decision-more').onclick(); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 10);
  assert.match(f.nodes.get('decision-status').textContent, /上次读到/);
  assert.equal(f.nodes.get('decision-more').hidden, true);
});

test('a fresh exact zero clears rows retained from an earlier independent page read', async () => {
  const f = fixture(); await flush();
  const sources = {
    approvals: { status: 'available', coverage: 'complete' },
    needsMe: { status: 'available', coverage: 'complete' },
  };
  f.decisions(async (offset, limit) => ({
    kind: 'decisions', version: 1, status: 'available', observedAt: 42 + offset, sources,
    totalCount: offset === 0 ? 11 : 0,
    items: offset === 0
      ? Array.from({ length: limit }, (_, index) => ({
        variantRef: `variant-${index}`, kind: 'repair', summary: `old ${index}`, navigation: { targets: ['origin'] },
      })) : [],
    page: { offset, limit, scope: 'known_rows', hasMore: offset === 0 },
  }));
  await f.controls.show('decisions'); await flush();
  f.nodes.get('decision-more').onclick(); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 0);
  assert.equal(f.nodes.get('decision-status').textContent, '暂无待办');
  assert.equal(f.nodes.get('pending-count').textContent, '0');
  assert.equal(f.nodes.get('decision-more').hidden, true);
});

test('an exact total change invalidates the mixed pagination view until a fresh first page', async () => {
  const f = fixture(); await flush();
  const sources = {
    approvals: { status: 'available', coverage: 'complete' },
    needsMe: { status: 'available', coverage: 'complete' },
  };
  f.decisions(async (offset, limit) => ({
    kind: 'decisions', version: 1, status: 'available', observedAt: 42 + offset, sources,
    totalCount: offset === 0 ? 11 : 10,
    items: offset === 0
      ? Array.from({ length: limit }, (_, index) => ({
        variantRef: `variant-${index}`, kind: 'repair', summary: `old ${index}`, navigation: { targets: [] },
      })) : [],
    page: { offset, limit, scope: 'known_rows', hasMore: offset === 0 },
  }));
  await f.controls.show('decisions'); await flush();
  f.nodes.get('decision-more').onclick(); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 0);
  assert.equal(f.nodes.get('decision-status').textContent, '待办已变化 · 请刷新查看最新列表');
  assert.equal(f.nodes.get('decision-reload').textContent, '刷新');
  assert.equal(f.nodes.get('decision-more').hidden, true);
});

test('a source coverage change also invalidates rows from the prior independent read', async () => {
  const f = fixture(); await flush();
  f.decisions(async (offset, limit) => ({
    kind: 'decisions', version: 1, status: 'partial', observedAt: 42 + offset,
    sources: {
      approvals: { status: 'available', coverage: offset === 0 ? 'complete' : 'partial' },
      needsMe: { status: 'unavailable', coverage: 'unknown' },
    },
    items: offset === 0
      ? Array.from({ length: limit }, (_, index) => ({
        variantRef: `variant-${index}`, kind: 'repair', summary: `old ${index}`, navigation: { targets: [] },
      })) : [],
    page: { offset, limit, scope: 'known_rows', hasMore: offset === 0 },
  }));
  await f.controls.show('decisions'); await flush();
  f.nodes.get('decision-more').onclick(); await flush();
  assert.equal(f.nodes.get('decision-list').children.length, 0);
  assert.equal(f.nodes.get('decision-status').textContent, '待办已变化 · 请刷新查看最新列表');
  assert.equal(f.nodes.get('decision-more').hidden, true);
});

test('unknown assistant history stays readable without becoming an unsolicited idle preview or deliverable', async () => {
  const f = fixture(); await flush();
  assert.ok(!f.motionCalls.includes('answered'));
  f.history(async () => ({ threadTitle: '猫猫球 · 伴随对话', messages: [
    { id: 'old', role: 'user', text: '之前的对话', name: '你' },
    { id: 'new-answer', role: 'assistant', text: '查询完成', name: '宪宪' },
  ], hasMore: false }));
  f.tick(); await flush();
  assert.equal(f.motionCalls.filter(value => value === 'answered').length, 0);
  assert.equal(f.controls.panel, 'none', 'an assistant id change alone cannot authorize proactive text');
  assert.equal(f.nodes.get('chat-transcript').children.at(-1).textContent, '查询完成');
  f.identity({ phase: 'idle', displayName: '宪宪', skin: 'xianxian-codex',
    nativeActivity: 'none', liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    duty: { catId: 'cat', displayName: '宪宪' }, carrier: { catId: 'cat', displayName: '宪宪' },
    nativeWork: { scopeId: '0123456789abcdef', revision: 1, active: [], recent: [{
      eventId: 'scope:1', taskId: 'scope/turn', kind: 'result', phase: 'result_handed_to_voice',
      occurredAt: Date.now(), expiresAt: Date.now() + 10_000, resultId: 'result-1', nativeCarrierCatId: 'cat',
    }] } });
  f.tick(); await flush();
  assert.ok(f.motionCalls.some(value => value.snapshot?.delivery?.resultId === 'result-1'));
});

test('unknown assistant history never enters the active call glance', async () => {
  const f = fixture(); await flush(); f.start(); await flush();
  f.history(async () => ({ threadTitle: '猫猫球 · 伴随对话', messages: [
    { id: 'unknown-answer', role: 'assistant', text: '后台查询完成', name: '宪宪' },
  ], hasMore: false }));
  f.tick(); await flush();
  const glance = [f.nodes.get('call-bubble-first').textContent, f.nodes.get('call-bubble-second').textContent];
  assert.equal(glance.some(text => text.includes('后台查询完成')), false);
  assert.equal(f.nodes.get('chat-transcript').children.at(-1).textContent, '后台查询完成');
});

test('native identity display keeps the selected companion separate from its live carrier', async () => {
  const f = fixture(); await flush();
  f.identity({ phase: 'talking', displayName: '旧配置名字', skin: 'xianxian-codex', nativeActivity: 'none',
    liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    nativeWork: { scopeId: '0123456789abcdef', revision: 0, active: [], recent: [] },
    duty: { catId: 'fable-5', displayName: '宪宪' }, carrier: { catId: 'codex-sol', displayName: '砚砚' } });
  f.tick(); await flush();
  assert.equal(f.nodes.get('menu-name').textContent, '猫猫球 · 宪宪陪伴中');
  assert.match(f.nodes.get('connection-scope').textContent, /宪宪陪伴中/u);
  assert.match(f.nodes.get('connection-scope').textContent, /Live 快端：砚砚 · 型号未核实/u);
  assert.match(f.nodes.get('connection-scope').textContent, /深思端：宪宪 · 型号未核实/u);
  assert.doesNotMatch(f.nodes.get('connection-scope').textContent, /5\.6|配置型号/u);
});
