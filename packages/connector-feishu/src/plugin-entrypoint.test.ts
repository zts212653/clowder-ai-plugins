import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import { parse } from 'yaml';

import moduleEntrypoint, { createFeishuPluginModule } from './plugin-entrypoint.js';
import type { FeishuConnectorRuntime } from './runtime.js';
import { FeishuAdapter } from './FeishuAdapter.js';
import { validateManifest } from '../../plugin-contract/dist/index.js';

const manifest = parse(await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8')) as unknown;

test('all seven connectors keep schema-valid original setup without permission migration actions', async () => {
  for (const name of ['feishu', 'dingtalk', 'telegram', 'wecom-agent', 'wecom-bot', 'weixin', 'xiaoyi']) {
    const value = parse(await readFile(new URL(`../../connector-${name}/plugin.yaml`, import.meta.url), 'utf8'));
    assert.equal(validateManifest(value).valid, true, name);
    assert.equal(value.configuration.some((field: { key: string }) =>
      /legacy_permissions|connector_permissions|permission.*Json|permissionRevision/.test(field.key)), false, name);
  }
});

test('module leaves existing permission data untouched and exposes no import action', async () => {
  const entrypoint = createFeishuPluginModule(() => ({ async start() {}, async stop() {}, outbound: {} }) as FeishuConnectorRuntime<FeishuAdapter>);
  const pluginHost = host({ connectionMode: 'webhook' }, { appSecret: 'secret' }, [], [], false);
  const existing = { v: 1, whitelistEnabled: true, commandAdminOnly: true,
    adminConfigured: true, adminOpenIds: ['existing-admin'], allowedGroups: [{ externalChatId: 'existing-group', addedAt: 12 }] };
  await pluginHost.storage.set('connector.permissions.v1', existing);
  const before = await pluginHost.storage.get('connector.permissions.v1');
  const active = await entrypoint.create(manifest).start(pluginHost);
  assert.deepEqual(Object.keys(active.actions).filter(key => key.startsWith('permissions.')), []);
  await active.stop({reason:'test'});
  assert.deepEqual(await pluginHost.storage.get('connector.permissions.v1'), before);
});

test('real Feishu entrypoint intercepts where before normal ingress and audits without wake', async () => {
  const sent: Array<{ idempotencyKey: string; sourceEventId?: string }> = []; const drafts: unknown[] = []; const replies: string[] = [];
  const entrypoint = createFeishuPluginModule(options => ({
    outbound: { async sendFormattedReply(_chat: string, value: { body: string }) { replies.push(value.body); } },
    async start() {}, async stop() {},
    async handleWebhook() {
      await options.host.deliver({ externalConversationId: 'chat-1', providerMessageId: 'where-event', text: '/where',
        externalSenderId: 'admin', conversation: { type: 'direct' } });
      return { kind: 'processed', messageId: 'where-event' };
    },
  }) as unknown as FeishuConnectorRuntime<FeishuAdapter>);
  const pluginHost = host({ connectionMode: 'webhook' }, { appSecret: 'secret' }, sent, drafts, false);
  await pluginHost.storage.set('thread-mappings.v1',[{key:'chat-1',threadId:'thread-1',createdAt:1},{key:'command-audit',threadId:'system',createdAt:1}]);
  pluginHost.threads.get=async id=>({id,title:id==='thread-1'?'Bound':'System',deepLinkUrl:`https://local/thread/${id}`,createdAt:1,lastActiveAt:1,featureRefs:[],preferredCats:[]});

  const active = await entrypoint.create(manifest).start(pluginHost);
  await active.actions['feishu.webhook']!({ request: { method: 'POST', path: 'feishu/events', query: {}, body: {}, rawBody: Buffer.from('{}'), headers: {} } });
  assert.equal(replies.length, 1); assert.match(replies[0]!, /Bound/);
  assert.equal(drafts.length, 1, 'quiet audit only, no normal ingress');
  const audit = drafts[0] as { threadId: string; wake?: unknown; payload: { provenance?: { origin?: unknown } } };
  assert.equal(audit.threadId, 'system'); assert.equal(audit.wake, undefined); assert.equal(audit.payload.provenance?.origin, undefined);
  await active.stop({reason:'test'});
});

function host(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
  sent: Array<{ idempotencyKey: string; sourceEventId?: string }> = [],
  drafts: unknown[] = [],
  initialized = true,
): ModulePluginHostShape {
  const state = new Map<string, { revision: number; value: unknown }>();
  // Existing owner-configured state for non-migration fixtures, not an activation default.
  if (initialized) state.set('connector.permissions.v1', { revision: 1, value: { v: 1, whitelistEnabled: false,
    commandAdminOnly: false, adminConfigured: true, adminOpenIds: [], allowedGroups: [] } });
  return {pluginInstanceId:'fixture-instance',dataPath:'/isolated/fixture-instance',
    config: { get: async key => config[key] },
    secrets: { get: async key => secrets[key] },
    storage: fixtureStorage({
      get: async key => state.get(key), list: async () => Object.fromEntries(state),
      set: async (key, value) => { const revision = (state.get(key)?.revision ?? 0) + 1; state.set(key, { revision, value }); return { revision }; },
      compareAndSet: async (key, expectedRevision, value) => {
        if (expectedRevision !== null || state.has(key)) return { applied: false };
        state.set(key, { revision: 1, value });
        return { applied: true, revision: 1 };
      }, delete: async key => ({ deleted: state.delete(key) }),
    }, [{ key: 'chat-1', threadId: 'thread-1', createdAt: 1 }]),
    tasks: {} as never,
    streams:{read:async function*(){}},
    threads: {get:async(id:string)=>({id,title:id,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]}),
create:async({title}:{title:string})=>({id:'thread-1',title,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]}),
list:async()=>[],
readMessages:async()=>[],
getCats:async()=>({participants:[],routableNow:[],routableNotJoined:[],notRoutable:[]}),
update:async(id:string)=>({id,title:id,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]}),
addParticipants:async({threadId}:{threadId:string})=>({id:threadId,title:threadId,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]})},
    messaging: {get: async () => null,
      subscribe: async () => undefined, unsubscribe: async () => undefined,
      send: async input => {
        sent.push({ idempotencyKey: input.idempotencyKey, sourceEventId: input.sourceEventId });
        drafts.push(input);
        return { messageId: 'message-1', threadId: input.threadId, revision: 1, messageHandle: 'handle-1', pendingPublication: true as const };
      },
    },
    log() {},
  };
}

test('default export is the deterministic package module entrypoint', () => {
  assert.equal(typeof moduleEntrypoint.create, 'function');
  assert.equal(typeof moduleEntrypoint.create(manifest).start, 'function');
});

test('module exposes both manifest-declared connector and webhook actions', async () => {
  const outbound = {
    async sendFormattedReply() {}, async sendMedia() {}, async sendReply() {},
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(() => ({
    outbound,
    async start() {}, async stop() {},
    async handleWebhook(input) {
      if ((input.body as { invalid?: boolean } | undefined)?.invalid) return { kind: 'invalid' } as never;
      return { kind: 'skipped', reason: 'test' };
    },
  } as FeishuConnectorRuntime<FeishuAdapter>));
  const config: Record<string, unknown> = { appId: 'app', connectionMode: 'webhook' };
  const secrets: Record<string, string> = { appSecret: 'secret', verificationToken: '' };
  const active = await entrypoint.create(manifest).start(host(config, secrets));
  assert.deepEqual(Object.keys(active.actions).sort(), [
    'feishu.disconnect', 'feishu.outbound', 'feishu.qr-generate', 'feishu.qr-status', 'feishu.test', 'feishu.webhook',
  ]);
  const request = {
    method: 'POST', path: 'feishu/events', query: {},
    body: { type: 'event_callback' }, rawBody: Buffer.from('{}'), headers: { 'content-type': 'application/json' },
  };
  assert.deepEqual(await active.actions['feishu.webhook']?.({ request }), {
    status: 200, headers: {}, body: { ok: true, skipped: 'test' },
  });
  await assert.rejects(async () => active.actions['feishu.webhook']?.({ body: request.body }), /request/u);
  await assert.rejects(async () => active.actions['feishu.webhook']?.({
    request: { ...request, body: { invalid: true } },
  }), /invalid result/u);
  await active.stop({reason:'test'});
});

test('lifecycle action drives Feishu placeholder edit and completion card through the adapter', async () => {
  const calls: unknown[][] = [];
  const outbound = {
    async sendPlaceholder(...args: unknown[]) { calls.push(['placeholder', ...args]); return 'message-1'; },
    async editMessage(...args: unknown[]) { calls.push(['edit', ...args]); return true; },
    async sendReply(...args: unknown[]) { calls.push(['reply', ...args]); },
    async finalizeStreamCard(...args: unknown[]) { calls.push(['finalize', ...args]); },
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(() => ({
    outbound, async start() {}, async stop() {},
  }) as FeishuConnectorRuntime<FeishuAdapter>);
  const active = await entrypoint.create(manifest).start(host(
    { appId: 'app', connectionMode: 'webhook' },
    { appSecret: 'secret', verificationToken: 'token' },
  ));
  const action = active.actions['feishu.outbound']!;
  await action({kind:'execution_status' as const,
    executionId: 'life-1', deliveryId: 'delivery-1', threadId: 'thread-1', state: 'started',
    presentation: { actor: { displayName: '砚砚', emoji: '🐱' }, thread: { shortId: 'thread-1' } },
  });
  await action({kind:'execution_status' as const, executionId: 'life-1', deliveryId: 'delivery-2', threadId: 'thread-1', state: 'catching_up' });
  await action({kind:'execution_status' as const,
    executionId: 'life-1', deliveryId: 'delivery-3', threadId: 'thread-1', state: 'settled', chainDone: true, outcome: 'completed',
  });
  assert.deepEqual(calls, [
    ['placeholder', 'chat-1', '【砚砚🐱】🤔 思考中...'],
    ['edit', 'chat-1', 'message-1', '🔄 收到新消息，正在重新整理回复…'],
    ['finalize', 'chat-1', 'message-1', '砚砚', 'completed'],
  ]);
  await active.stop({reason:'test'});
});

test('presentation v2 started uses placeholderLine and suffixes the recorded reply sender name', async () => {
  const calls: unknown[][] = [];
  let deliver!: (message: Record<string, unknown>) => Promise<void>;
  const outbound = {
    async sendPlaceholder(...args: unknown[]) { calls.push(['placeholder', ...args]); return 'message-1'; },
    async editMessage(...args: unknown[]) { calls.push(['edit', ...args]); return true; },
    async sendReply(...args: unknown[]) { calls.push(['reply', ...args]); },
    async finalizeStreamCard(...args: unknown[]) { calls.push(['finalize', ...args]); },
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule((options) => {
    deliver = options.host.deliver as unknown as typeof deliver;
    return { outbound, async start() {}, async stop() {} } as FeishuConnectorRuntime<FeishuAdapter>;
  });
  const active = await entrypoint.create(manifest).start(host(
    { appId: 'app', connectionMode: 'webhook' },
    { appSecret: 'secret', verificationToken: 'token' },
  ));
  await deliver({
    externalConversationId: 'chat-1', providerMessageId: 'provider-1', text: 'inbound',
    conversation: { type: 'group', title: 'Chat' },
    sender: { id: 'user-1', name: '张三' },
  });
  const action = active.actions['feishu.outbound']!;
  await action({kind:'execution_status' as const,
    executionId: 'life-2', deliveryId: 'delivery-1', threadId: 'thread-1', state: 'started',
    presentation: { actor: { displayName: '砚砚', emoji: '🐱' }, thread: { shortId: 'thread-1' } },
    placeholderLine: '收到，马上处理…',
    replyTo: 'message-1',
  });
  assert.deepEqual(calls, [['placeholder', 'chat-1', '【砚砚🐱→张三】收到，马上处理…']]);
  await active.stop({reason:'test'});
});

test('blocked then settled failed leaves the Feishu recovery card untouched', async () => {
  const edits: Array<{ messageId: string; content: string }> = [];
  const outbound = new FeishuAdapter('app', 'secret', { info() {}, warn() {}, error() {}, debug() {} });
  outbound._injectSendMessage(async () => ({ data: { message_id: 'message-1' } }));
  outbound._injectEditMessage(async input => { edits.push(input); });
  const entrypoint = createFeishuPluginModule(() => ({
    outbound, async start() {}, async stop() {},
  }) as FeishuConnectorRuntime<FeishuAdapter>);
  const active = await entrypoint.create(manifest).start(host(
    { appId: 'app', connectionMode: 'webhook' },
    { appSecret: 'secret', verificationToken: 'token' },
  ));
  const action = active.actions['feishu.outbound']!;
  await action({kind:'execution_status' as const, executionId: 'blocked-life', deliveryId: 'delivery-1', threadId: 'thread-1', state: 'started', presentation: { actor: { displayName: '砚砚', emoji: '🐱' }, thread: { shortId: 'thread-1' } } });
  await action({kind:'execution_status' as const, executionId: 'blocked-life', deliveryId: 'delivery-2', threadId: 'thread-1', state: 'blocked', reason: 'needs_user' });
  await action({kind:'execution_status' as const, executionId: 'blocked-life', deliveryId: 'delivery-3', threadId: 'thread-1', state: 'settled', chainDone: false, outcome: 'failed' });
  assert.deepEqual(edits, [{
    messageId: 'message-1',
    content: '⚠️ 未能完成最新消息重读（needs_user）。请打开 Clowder AI 重试。',
  }]);
  await active.stop({reason:'test'});
});

test('Host-shaped Feishu URL verification returns a strict HTTP challenge', async () => {
  const outbound = { async sendFormattedReply() {}, async sendMedia() {}, async sendReply() {} } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(() => ({
    outbound, async start() {}, async stop() {},
    async handleWebhook(input) {
      assert.deepEqual(input, { body: { type: 'url_verification', challenge: 'proof' } });
      return { kind: 'challenge', response: { challenge: 'proof' } };
    },
  } as FeishuConnectorRuntime<FeishuAdapter>));
  const active = await entrypoint.create(manifest).start(host({ appId: 'app' }, { appSecret: 'secret', verificationToken: '' }));
  assert.deepEqual(await active.actions['feishu.webhook']?.({ request: {
    method: 'POST', path: 'feishu/events', query: {},
    body: { type: 'url_verification', challenge: 'proof' }, rawBody: Buffer.from('{}'), headers: {},
  } }), { status: 200, headers: {}, body: { challenge: 'proof' } });
  await active.stop({reason:'test'});
});

test('replayed Feishu webhook derives the same Host idempotency and source event keys', async () => {
  const sent: Array<{ idempotencyKey: string; sourceEventId?: string }> = [];
  const drafts: unknown[] = [];
  let connected = true;
  let providerDownloads = 0;
  const outbound = {
    async sendFormattedReply() {}, async sendMedia() {}, async sendReply() {},
    async downloadInboundMedia() { providerDownloads += 1; return Buffer.from('provider-bytes'); },
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(options => ({
    get outbound() {
      if (!connected) throw new Error('Feishu connector is not configured');
      return outbound;
    },
    async start() {}, async stop() {}, async disconnect() { connected = false; },
    async handleWebhook(input) {
      assert.deepEqual(input, { body: { event: 'same-provider-message' } });
      await options.host.deliver({
        externalConversationId: 'chat-1', providerMessageId: 'provider-message-1', text: 'hello',
        attachments: [{ type: 'image', platformKey: 'private-image-key' }],
        conversation: { type: 'direct' },
      });
      return { kind: 'processed', messageId: 'provider-message-1' };
    },
  } as FeishuConnectorRuntime<FeishuAdapter>));
  const active = await entrypoint.create(manifest).start(host({ appId: 'app' }, { appSecret: 'secret', verificationToken: '' }, sent, drafts));
  const payload = { request: {
    method: 'POST', path: 'feishu/events', query: {},
    body: { event: 'same-provider-message' }, rawBody: Buffer.from('{}'), headers: {},
  } };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await active.actions['feishu.webhook']?.(payload), {
      status: 200, headers: {}, body: { ok: true, messageId: 'provider-message-1' },
    });
  }
  assert.deepEqual(sent, [
    { idempotencyKey: 'provider-message-1', sourceEventId: 'provider-message-1' },
  ]);
  const serialized = JSON.stringify(drafts);
  assert.equal(serialized.includes('private-image-key'), false);
  assert.equal(drafts.every((item) => /"reference":"pmr_feishu_/u.test(JSON.stringify(item))), true);
  const reference = ((drafts[0] as { payload: { elements: Array<{ kind: string; payload: { reference?: string } }> } })
    .payload.elements.find(element => element.kind === 'media_ref')?.payload.reference);
  assert.equal(typeof reference, 'string');
  await active.actions['feishu.disconnect']?.({});
  await active.stop({reason:'disabled'});
  await assert.rejects(async()=>{for await(const _chunk of active.streams!.read(reference!)){}},/revoked/);
  assert.equal(providerDownloads, 0, 'a stopped module must not download provider media');
  await active.stop({reason:'test'});
});

test('webhook media download addresses the IM message, not the delivery event ID', async () => {
  const drafts: unknown[] = [];
  const downloads: Array<{ sourceEventId: string; platformKey: string }> = [];
  const outbound = {
    async sendFormattedReply() {}, async sendMedia() {}, async sendReply() {},
    async downloadInboundMedia(locator: { sourceEventId: string; platformKey: string }) {
      downloads.push(locator);
      return Buffer.from('provider-bytes');
    },
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(options => ({
    get outbound() { return outbound; },
    async start() {}, async stop() {},
    async handleWebhook() {
      await options.host.deliver({
        externalConversationId: 'chat-1', providerMessageId: 'event-1',
        mediaSourceMessageId: 'message-1', text: 'report',
        attachments: [{ type: 'file', platformKey: 'private-file-key', fileName: 'report.pdf' }],
        conversation: { type: 'direct' },
      });
      return { kind: 'processed', messageId: 'event-1' };
    },
  } as unknown as FeishuConnectorRuntime<FeishuAdapter>));
  const active = await entrypoint.create(manifest).start(host(
    { appId: 'app' }, { appSecret: 'secret' }, [], drafts,
  ));
  await active.actions['feishu.webhook']?.({ request: {
    method: 'POST', path: 'feishu/events', query: {},
    body: { event: 'media' }, rawBody: Buffer.from('{}'), headers: {},
  } });
  const reference = ((drafts[0] as { payload: { elements: Array<{ kind: string; payload: { reference?: string } }> } })
    .payload.elements.find(element => element.kind === 'media_ref')?.payload.reference);
  assert.equal(typeof reference, 'string');
  for await (const _chunk of active.streams!.read(reference!)) { /* consume */ }
  assert.deepEqual(downloads, [{
    sourceEventId: 'message-1', type: 'file', platformKey: 'private-file-key', fileName: 'report.pdf',
  }]);
  await active.stop({ reason: 'test' });
});

function richDelivery() {
  return {kind:'message' as const,
    deliveryId: 'delivery-1', threadId: 'thread-1',
    presentation: { actor: { displayName: 'Cat', emoji: '🐱' }, thread: { shortId: 'thread-1' } },
    envelope: {
      messageId: 'message-1', revision: 1, threadId: 'thread-1',
      actor: { kind: 'cat', id: 'cat-1' }, audience: { kind: 'public' }, occurredAt: '2026-09-22T00:00:00.000Z',
      payload: { provenance: { origin: { kind: 'host' }, epistemicStatus: 'observation' }, elements: [
        { elementId: 't1', kind: 'text', payload: { text: '正文' } },
        { elementId: 'u1', kind: 'media_unavailable', payload: { type: 'image', fileName: 'diagram.png', reason: 'source_expired' } },
        { elementId: 'm1', kind: 'media_ref', payload: { type: 'audio', reference: 'hmr_audio-1', fileName: 'voice.opus' } },
        { elementId: 'm2', kind: 'media_ref', payload: { type: 'image', reference: 'hmr_denied' } },
        { elementId: 'm3', kind: 'media_ref', payload: { type: 'file', reference: 'legacy-provider-key' } },
        { elementId: 'm4', kind: 'media_ref', payload: { type: 'video', reference: 'hmr_video-1' } },
        { elementId: 'm5', kind: 'media_ref', payload: { type: 'file', reference: 'hmr_large', fileName: 'large.bin' } },
        { elementId: 'w1', kind: 'media_warning', payload: { mediaElementId: 'm1', stage: 'transcription', reason: 'processing_failed' } },
        { elementId: 'r1', kind: 'rich_block', payload: { id: 'b1', kind: 'card', v: 1, title: 'T', bodyMarkdown: 'B' } },
        { elementId: 'r2', kind: 'rich_block', payload: { id: 'b2', kind: 'checklist', v: 1, title: 'L', items: [{ id: 'i1', text: 'a', checked: true }, { id: 'i2', text: 'b' }] } },
      ] },
    },
  };
}

test('rich blocks and typed media notices route to sendRichMessage instead of sendFormattedReply', async () => {
  const calls: Array<{ operation: string; value: unknown }> = [];
  const outbound = {
    async sendRichMessage(...args: unknown[]) { calls.push({ operation: 'provider.rich', value: args }); },
    async sendFormattedReply(...args: unknown[]) { calls.push({ operation: 'provider.formatted', value: args }); },
    async sendMedia(chatId: string, payload: Record<string, unknown>) {
      if (payload.fileName === 'large.bin') throw new RangeError('provider limit');
      assert.equal('url' in payload, false);
      assert.equal('absPath' in payload, false);
      assert.ok(payload.content !== undefined);
      const chunks: Buffer[] = [];
      for await (const chunk of payload.content as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
      calls.push({ operation: 'provider.media', value: [chatId, payload.type, Buffer.concat(chunks).toString(), payload.fileName] });
    },
    async sendReply(...args: unknown[]) { calls.push({ operation: 'provider.notice', value: args }); },
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(() => ({ outbound, async start() {}, async stop() {} }) as FeishuConnectorRuntime<FeishuAdapter>);
  const host: ModulePluginHostShape = {pluginInstanceId:'fixture-instance',dataPath:'/isolated/fixture-instance',
    config: { get: async key => (key === 'appId' ? 'app' : undefined) }, secrets: { get: async () => 'secret' },
    storage: fixtureStorage({} as never, [{ key: 'chat-1', threadId: 'thread-1', createdAt: 1 }]), tasks: {} as never,
    streams:{read:async function*(reference:string){if(reference==='hmr_denied')throw Object.assign(new Error('denied'),{name:'MEDIA_ACCESS_DENIED'});yield Buffer.from('voice-');yield Buffer.from('bytes');}},
    threads: {get:async(id:string)=>({id,title:id,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]}),
create:async({title}:{title:string})=>({id:'thread-1',title,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]}),
list:async()=>[],
readMessages:async()=>[],
getCats:async()=>({participants:[],routableNow:[],routableNotJoined:[],notRoutable:[]}),
update:async(id:string)=>({id,title:id,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]}),
addParticipants:async({threadId}:{threadId:string})=>({id:threadId,title:threadId,createdAt:1,lastActiveAt:1,deepLinkUrl:"https://local/thread",preferredCats:[],featureRefs:[]})},
    messaging: {get: async () => null,
      subscribe: async () => undefined,
      unsubscribe: async () => undefined,
      send: async input => ({ messageId: 'host-message-1', threadId: input.threadId }),
    },
    log() {},
  };

  const active = await entrypoint.create(manifest).start(host);
  await active.actions['feishu.outbound']?.(richDelivery());
  assert.deepEqual(calls, [
    { operation: 'provider.rich', value: ['chat-1', '正文\n\n⚠️ 媒体不可用：diagram.png（来源已过期）\n\n⚠️ 媒体处理警告：voice.opus（转写处理失败）', [
      { id: 'b1', kind: 'card', v: 1, title: 'T', bodyMarkdown: 'B' },
      { id: 'b2', kind: 'checklist', v: 1, title: 'L', items: [{ id: 'i1', text: 'a', checked: true }, { id: 'i2', text: 'b' }] },
    ], 'Cat', undefined] },
    { operation: 'provider.media', value: ['chat-1', 'audio', 'voice-bytes', 'voice.opus'] },
    { operation: 'provider.notice', value: ['chat-1', '【Cat🐱】\n⚠️ 媒体不可用（读取或上传失败）', undefined] },
    { operation: 'provider.notice', value: ['chat-1', '【Cat🐱】\n⚠️ 媒体不可用（旧引用无法读取）', undefined] },
    { operation: 'provider.notice', value: ['chat-1', '【Cat🐱】\n⚠️ 视频附件暂不支持发送', undefined] },
    { operation: 'provider.notice', value: ['chat-1', '【Cat🐱】\n⚠️ 媒体过大，超过飞书发送上限', undefined] },
  ]);
  calls.length = 0;
  const typedOnly = richDelivery();
  typedOnly.deliveryId = 'delivery-typed-only';
  typedOnly.envelope.payload.elements = typedOnly.envelope.payload.elements.filter(element => (
    element.kind === 'text' || element.kind === 'media_unavailable'
  ));
  await active.actions['feishu.outbound']?.(typedOnly);
  assert.deepEqual(calls.map(call => call.operation), ['provider.formatted']);
  await active.stop({reason:'test'});
});

test('outbound attaches replyToSender metadata from the recorded inbound mapping (group @ parity)', async () => {
  const calls: Array<{ operation: string; value: unknown }> = [];
  let inbound!: (message: import('./runtime.js').FeishuHostInboundMessage) => Promise<void>;
  const outbound = {
    async sendFormattedReply(...args: unknown[]) { calls.push({ operation: 'provider.send', value: args }); },
    async sendMedia() {}, async sendReply() {},
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule((options) => {
    inbound = options.host.deliver;
    return { outbound, async start() {}, async stop() {} } as FeishuConnectorRuntime<FeishuAdapter>;
  });
  const active = await entrypoint.create(manifest).start(host(
    { appId: 'app', connectionMode: 'webhook' },
    { appSecret: 'secret', verificationToken: '' },
  ));
  await inbound({
    externalConversationId: 'chat-1',
    providerMessageId: 'provider-1',
    text: 'inbound',
    sender: { id: 'sender-1', name: 'Sender' },
    conversation: { type: 'group' },
  });
  const delivery = () => ({kind:'message' as const,
    deliveryId: 'delivery-1', threadId: 'thread-1',
    presentation: { actor: { displayName: 'Cat', emoji: '🐱' }, thread: { shortId: 'thread-1' } },
    envelope: {
      messageId: 'message-1', revision: 1, threadId: 'thread-1',
      actor: { kind: 'cat', id: 'cat-1' }, audience: { kind: 'public' }, occurredAt: '2026-09-22T00:00:00.000Z',
      payload: { provenance: { origin: { kind: 'host' }, epistemicStatus: 'observation' }, elements: [
        { elementId: 't1', kind: 'text', payload: { text: '正文' } },
      ] },
    },
  });
  const matched = delivery() as ReturnType<typeof delivery> & { envelope: { replyTo?: string } };
  matched.envelope.replyTo = 'message-1';
  await active.actions['feishu.outbound']?.(matched);
  const sent = calls.find(call => call.operation === 'provider.send')?.value as unknown[];
  assert.equal(sent[0], 'chat-1');
  assert.equal((sent[1] as { header: string }).header, 'Cat');
  assert.deepEqual(sent[2], { replyToSender: { id: 'sender-1', name: 'Sender' } });
  calls.length = 0;
  const missed = delivery() as ReturnType<typeof delivery> & { envelope: { replyTo?: string } };
  missed.deliveryId = 'delivery-2';
  missed.envelope.replyTo = 'host-unknown';
  await active.actions['feishu.outbound']?.(missed);
  const missedSent = calls.find(call => call.operation === 'provider.send')?.value as unknown[];
  assert.equal(missedSent[2], undefined);
  await active.stop({reason:'test'});
});

test('outbound delivery without presentation is rejected by the subscription guard', async () => {
  const calls: unknown[][] = [];
  const outbound = {
    async sendFormattedReply(...args: unknown[]) { calls.push(['formatted', ...args]); },
    async sendMedia() {}, async sendReply() {},
  } as unknown as FeishuAdapter;
  const entrypoint = createFeishuPluginModule(() => ({
    outbound, async start() {}, async stop() {},
  }) as FeishuConnectorRuntime<FeishuAdapter>);
  const active = await entrypoint.create(manifest).start(host(
    { appId: 'app', connectionMode: 'webhook' },
    { appSecret: 'secret', verificationToken: '' },
  ));
  const delivery = {kind:'message' as const,
    deliveryId: 'delivery-1', threadId: 'thread-1',
    envelope: {
      messageId: 'message-1', revision: 1, threadId: 'thread-1',
      actor: { kind: 'cat', id: 'cat-1' }, audience: { kind: 'public' }, occurredAt: '2026-09-22T00:00:00.000Z',
      payload: { provenance: { origin: { kind: 'host' }, epistemicStatus: 'observation' }, elements: [
        { elementId: 't1', kind: 'text', payload: { text: '正文' } },
      ] },
    },
  };
  await assert.rejects(
    async () => active.actions['feishu.outbound']?.(delivery),
    /presentation/i,
  );
  assert.deepEqual(calls, [], 'the provider must not be reached for a rejected delivery');
  await active.stop({reason:'test'});
});

function fixtureStorage(base: Partial<import('@clowder-ai/plugin-sdk').PluginStorageHost>, mappings: readonly {key:string;threadId:string;createdAt?:number}[]) {
 const entries=new Map<string,{revision:number;value:unknown}>();
 entries.set('thread-mappings.v1',{revision:1,value:mappings.map(row=>({...row,createdAt:row.createdAt??1}))});
 return {
  async get(key:string){return key==='thread-mappings.v1'?entries.get(key):(await base.get?.(key)??entries.get(key));},
  async list(){return {...await base.list?.(),...Object.fromEntries(entries)};},
  async set(key:string,value:unknown){const original=await base.set?.(key,value);const revision=original?.revision??(entries.get(key)?.revision??0)+1;if(key==='thread-mappings.v1'||!await base.get?.(key))entries.set(key,{revision,value});else entries.delete(key);return {revision};},
  async compareAndSet(key:string,expected:number|null,value:unknown){
   if(key!=='thread-mappings.v1'&&base.compareAndSet)return base.compareAndSet(key,expected,value);
   const current=await this.get(key);if((current?.revision??null)!==expected)return {applied:false,revision:current?.revision};
   return {applied:true,...await this.set(key,value)};
  },
  async delete(key:string,expected?:number){const current=await this.get(key);if(expected!==undefined&&current?.revision!==expected)return {deleted:false,revision:current?.revision};entries.delete(key);return await base.delete?.(key,expected)??{deleted:!!current};},
 };
}
