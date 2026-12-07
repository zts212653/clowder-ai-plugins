// How much the gateway reads from the host for messages (owner instance, boot125: every reconnect re-read
// every watched thread at once, and every message event re-read the latest 30; a plugin swap: the start
// paged every recent thread back ten days, two at a time, and kept the host near fully busy for minutes).
// An event that names messages reads just those ids (their bodies in the event are not the history
// projection); a catch-up reads the latest page. Every read goes through one scheduler: per thread
// coalesced, at most two in flight. The start and every sweep read one thread at a time and rest after
// each read as long as it took. All data is made up.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { MessageIntake } from '../src/state/message-intake.ts';
import { GatewayStore } from '../src/state/store.ts';
import type { UpstreamClient } from '../src/upstream/http.ts';
import { ReconnectBackoff } from '../src/upstream/socket.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call, events, until } from './https-client.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const P = 'thread_demo_parent';
let seq = 0;
function msg(threadId: string, kind: 'owner' | string, at: number, extra: Record<string, unknown> = {}) {
  const id = `${String(at).padStart(16, '0')}-${String(++seq).padStart(6, '0')}-0000demo`;
  return kind === 'owner'
    ? { id, timestamp: at, content: `示例：主人第 ${seq} 句`, type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, threadId, ...extra }
    : { id, timestamp: at, content: `示例：猫第 ${seq} 句`, type: 'assistant', from: { kind: 'agent', catId: kind }, catId: kind, threadId, lifecycle: { status: 'completed' }, ...extra };
}

/**
 * After a background read the next one waits at least as long as this one took (the fake's own time for
 * it; the gateway's is a little longer). Timers can fire a millisecond early, hence the slack.
 */
function assertRested(reads: ReadonlyArray<{ startedAt: number; endedAt?: number }>) {
  for (let i = 1; i < reads.length; i++) {
    const prev = reads[i - 1]!;
    const took = prev.endedAt! - prev.startedAt;
    const rested = reads[i]!.startedAt - prev.endedAt!;
    assert.ok(rested >= took - 2, `read ${i} started ${rested} ms after read ${i - 1} ended, which took ${took} ms`);
  }
}

/** One conversation the owner talks in, with `kids` conversations opened from it: all of them watched. */
async function boot(kids: number, options: { messagesDelayMs?: number; parentHistory?: number } = {}) {
  const now = Date.now();
  const kidIds = Array.from({ length: kids }, (_, i) => `thread_demo_kid_${String(i).padStart(2, '0')}`);
  const threads = [
    { id: P, title: '示例：总线', lastActiveAt: now - MIN, participants: ['opus55'] },
    ...kidIds.map((id, i) => ({ id, title: `示例：子线 ${i}`, parentThreadId: P, lastActiveAt: now - 2 * MIN, participants: ['opus55'] })),
  ];
  const older = Array.from({ length: options.parentHistory ?? 0 }, (_, i) => msg(P, i % 3 ? 'opus55' : 'owner', now - 3 * DAY + i * MIN));
  const messages = new Map<string, any[]>([[P, [...older, msg(P, 'owner', now - 10 * MIN), msg(P, 'opus55', now - 9 * MIN)]], ...kidIds.map((id) => [id, [msg(id, 'opus55', now - 8 * MIN)]] as [string, any[]])]);
  const upstream = await startFakeUpstream({ cats: [{ id: 'opus55', nickname: '宪宪' }], threads, messages, executions: [], groups: [], constellation: null, cancel: () => ({ status: 200, body: {} }) });
  upstream.state.messagesDelayMs = options.messagesDelayMs ?? 0;
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-load-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  await call(port, 'GET', '/v1/home', { key }); // ready
  await until(async () => (await upstream.roomSize(`thread:${P}`)) > 0 && (kids === 0 || (await upstream.roomSize(`thread:${kidIds.at(-1)}`)) > 0));
  // The first-connect catch-up is done: every thread read at start, then once more by the sweep.
  await until(() => [P, ...kidIds].every((id) => upstream.messageReads.filter((r) => r.threadId === id).length >= 2), 20_000);
  await new Promise((r) => setTimeout(r, 100));
  return {
    upstream,
    port,
    key,
    kidIds,
    focus: (id: string | null) => call(port, 'POST', '/v1/focus', { key, body: { conversationId: id } }),
    reads: (threadId?: string) => upstream.messageReads.filter((r) => !threadId || r.threadId === threadId),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

test('reconnect backoff: 1 s, 2 s, 5 s, 10 s, 30 s (±20%); only a connection that stayed up 60 s starts over', () => {
  let now = 0;
  let random = 0.5;
  const backoff = new ReconnectBackoff(() => now, () => random);
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    backoff.connected();
    now += 45_000; // each lives 45 s, then a ping timeout
    delays.push(backoff.next());
  }
  assert.deepEqual(delays, [1000, 2000, 5000, 10_000, 30_000, 30_000]);
  backoff.connected();
  now += 61_000;
  assert.equal(backoff.next(), 1000); // stayed up past 60 s: from the start again
  assert.equal(backoff.next(), 2000); // a failed try (no connection) keeps growing
  random = 0;
  assert.equal(backoff.next(), 4000); // 5 s − 20%
  random = 0.999_999;
  assert.equal(backoff.next(), 12_000); // 10 s + 20%
});

/**
 * A finished cat reply as `/api/messages` gives it (the history projection: `type`, `origin`, the output
 * layout, a hydrated `replyPreview`), and as the host's event snapshot carries it: no `type`, `replyTo` only.
 */
function finishedReply(threadId: string, at: number, earlier: string, final: string) {
  const content = `${earlier}\n\n${final}`;
  const turn = `inv_demo_${++seq}`;
  const use = { id: `tool_demo_use_${seq}`, executionRef: turn, type: 'tool_use', label: 'opus55 → Read', toolName: 'Read', timestamp: at - 2000, toolUseId: `call_demo_${seq}` };
  const result = { id: `tool_demo_result_${seq}`, executionRef: turn, type: 'tool_result', label: 'opus55 → Read', detail: '示例：读完', timestamp: at - 1000, toolUseId: `call_demo_${seq}`, status: 'ok', endTimeMs: at - 1000 };
  const history = msg(threadId, 'opus55', at, {
    content,
    type: 'assistant',
    origin: 'stream',
    toolEvents: [use, result],
    lifecycle: { kind: 'response', status: 'completed', invocationId: turn },
    replyTo: 'msg_demo_parent',
    replyPreview: { content: '示例：被问的那句', kind: 'text' },
    extra: {
      stream: { invocationId: `exec_${turn}`, turnInvocationId: turn },
      outputLayout: {
        v: 1,
        status: 'available',
        basis: 'successful_turn_last_tool',
        owner: { threadId, catId: 'opus55', turnInvocationId: turn },
        contentRevision: { length: content.length, sha256: createHash('sha256').update(content).digest('hex') },
        runs: [
          { id: 'early', channel: 'commentary', start: 0, end: earlier.length, gluePrefixLength: 0 },
          { id: 'final', channel: 'final', start: earlier.length, end: content.length, gluePrefixLength: 2 },
        ],
        order: [
          { kind: 'run', runId: 'early' },
          { kind: 'tool', toolEventId: use.id, executionRef: turn },
          { kind: 'tool', toolEventId: result.id, executionRef: turn },
          { kind: 'run', runId: 'final' },
        ],
      },
    },
  });
  const { type: _type, replyPreview: _preview, ...snapshot } = history as typeof history & { replyPreview?: unknown };
  return { history, snapshot };
}

test('an event naming a final message reads it by id, so it enters as the history shows it (split and quote)', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const before = g.reads(P).length;
  const homeReads = g.upstream.constellationReads.length;
  const { history, snapshot } = finishedReply(P, Date.now(), '示例：我先去看一眼。', '示例：看完了，都接上了。');
  g.upstream.state.messages.get(P)!.push(history);
  // As the host (lifecycle-message-update.ts emitSnapshot): `{commit?, threadId, message}`.
  g.upstream.io.to(`thread:${P}`).emit('message_lifecycle_updated', { commit: 'applied', threadId: P, message: { ...snapshot, mentionsUser: true } });
  const got = await sse.waitFor((e) => e.event === 'message' && e.data.message.id === history.id);
  assert.deepEqual([got.data.message.earlier, got.data.message.text], [[{ text: '示例：我先去看一眼。' }], '示例：看完了，都接上了。']);
  assert.equal(got.data.message.quote?.text, '示例：被问的那句');
  assert.deepEqual(g.reads(P).slice(before).map((r) => r.messageIds), [[history.id]]); // one read, by id
  await until(() => g.upstream.constellationReads.length > homeReads); // it @-ed the owner: home data is read again at once
  // A snapshot still being written is ignored, as before.
  const draft = msg(P, 'opus55', Date.now(), { content: '示例：还在写', lifecycle: { status: 'processing' } });
  g.upstream.io.to(`thread:${P}`).emit('message_lifecycle_updated', { threadId: P, message: draft });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(g.reads(P).slice(before).length, 1);
  sse.close();
});

test('delivered messages are read by id too; a burst of events for one thread is one read with all their ids', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const before = g.reads(P).length;
  const owner = msg(P, 'owner', Date.now(), { content: '示例：送达的一句', replyTo: 'msg_demo_parent', replyPreview: { content: '示例：被回的那句', kind: 'text' } });
  const { type: _t, replyPreview: _p, ...ownerSnapshot } = owner as typeof owner & { replyPreview?: unknown };
  const replies = [0, 1].map((i) => finishedReply(P, Date.now() + 10 + i, `示例：前面 ${i}`, `示例：回答 ${i}`));
  g.upstream.state.messages.get(P)!.push(owner, ...replies.map((r) => r.history));
  g.upstream.io.to(`thread:${P}`).emit('messages_delivered', { threadId: P, messageIds: [owner.id], deliveredAt: Date.now(), messages: [ownerSnapshot] });
  for (const r of replies) g.upstream.io.to(`thread:${P}`).emit('message_lifecycle_updated', { commit: 'applied', threadId: P, message: r.snapshot });
  const delivered = await sse.waitFor((e) => e.event === 'message' && e.data.message.id === owner.id);
  assert.equal(delivered.data.message.quote?.text, '示例：被回的那句');
  await sse.waitFor((e) => e.event === 'message' && e.data.message.id === replies[1]!.history.id);
  await new Promise((r) => setTimeout(r, 400));
  const reads = g.reads(P).slice(before);
  assert.deepEqual(reads.map((r) => [...(r.messageIds ?? [])].sort()), [[owner.id, ...replies.map((r) => r.history.id)].sort()]);
  sse.close();
});

test('a burst of appends reads just those messages, in one read', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const before = g.reads(P).length;
  const burst = [0, 1, 2].map((i) => msg(P, 'opus55', Date.now() + i, { content: `示例：第 ${i} 条` }));
  g.upstream.state.messages.get(P)!.push(...burst);
  for (const m of burst) g.upstream.io.to(`thread:${P}`).emit('thread_message_appended', { threadId: P, messageId: m.id, catId: 'opus55' });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：第 2 条');
  await new Promise((r) => setTimeout(r, 400));
  const reads = g.reads(P).slice(before);
  assert.deepEqual(reads.map((r) => [...(r.messageIds ?? ['(not by id)'])].sort()), [burst.map((m) => m.id).sort()]);
  sse.close();
});

test('a burst of finished turns in one thread reads its latest page once', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const before = g.reads(P).length;
  g.upstream.state.messages.get(P)!.push(msg(P, 'opus55', Date.now(), { content: '示例：说完了' }));
  for (const catId of ['opus55', 'opus55', 'opus55']) g.upstream.io.to(`thread:${P}`).emit('agent_message', { type: 'done', catId, threadId: P, isFinal: true });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：说完了');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(g.reads(P).slice(before).map((r) => [r.limit, r.after ?? null, r.messageIds ?? null]), [[30, null, null]]);
  sse.close();
});

test('review: a message missed while disconnected is found although a newer one came in live (A known, B missed, C live)', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const now = Date.now();
  const missed = msg(P, 'opus55', now, { content: '示例：断线时说的 B' }); // on the host, no event reached the gateway
  g.upstream.state.messages.get(P)!.push(missed);
  const live = msg(P, 'opus55', now + 1000, { content: '示例：后来实时到的 C' });
  const before = g.reads(P).length;
  g.upstream.state.messages.get(P)!.push(live);
  g.upstream.io.to(`thread:${P}`).emit('message_lifecycle_updated', { commit: 'applied', threadId: P, message: live });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：后来实时到的 C');
  assert.deepEqual(g.reads(P).slice(before).map((r) => r.messageIds), [[live.id]]); // C alone, by id: B is not seen yet
  g.upstream.io.to(`thread:${P}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: P, isFinal: true }); // a catch-up
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：断线时说的 B');
  sse.close();
});

test('start: each recent thread once, its latest page only, one thread at a time, resting after each read as long as it took', async (t) => {
  const g = await boot(9, { messagesDelayMs: 40, parentHistory: 150 });
  t.after(g.close);
  const reads = g.upstream.messageReads;
  const all = [P, ...g.kidIds];
  t.diagnostic(`start, 10 recent threads (one with ${150 + 2} messages): ${reads.length} message reads, at most ${g.upstream.messagesInFlightMax()} in flight`);
  // The backfill: every recent thread once, its latest page; nothing is paged back (the parent has 152 messages).
  assert.deepEqual(new Set(reads.slice(0, all.length).map((r) => r.threadId)), new Set(all));
  assert.ok(reads.every((r) => r.limit === 30 && r.before === null && !r.after && !r.messageIds), 'latest pages only');
  // Then the first-connect sweep of the watched threads: the same, through the gentle lane.
  assert.equal(reads.length, 2 * all.length);
  assert.equal(g.upstream.messagesInFlightMax(), 1);
  assertRested(reads.slice(0, all.length));
  assertRested(reads.slice(all.length));
});

test('a reconnect catches up 50 watched threads, each once, one at a time, resting after each read', async (t) => {
  const g = await boot(49);
  t.after(g.close);
  g.upstream.state.messagesDelayMs = 30;
  g.upstream.resetMessagesInFlightMax();
  const before = g.upstream.messageReads.length;
  g.upstream.restart(); // the socket drops (ping timeout); the gateway reconnects and catches up
  const watched = [P, ...g.kidIds];
  await until(() => new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)).size >= watched.length, 15_000);
  await new Promise((r) => setTimeout(r, 500));
  const reads = g.upstream.messageReads.slice(before);
  t.diagnostic(`reconnect, 50 watched threads: ${reads.length} message reads (${reads.filter((r) => !r.after && !r.messageIds).length} latest-page reads of limit ${reads[0]?.limit}), at most ${g.upstream.messagesInFlightMax()} in flight`);
  assert.equal(reads.length, watched.length); // each watched thread once
  assert.ok(reads.every((r) => !r.after && !r.messageIds && r.limit === 30), 'each a latest-page read');
  assert.deepEqual(new Set(reads.map((r) => r.threadId)), new Set(watched));
  assert.equal(g.upstream.messagesInFlightMax(), 1);
  assertRested(reads);
});

test('two reconnects overlapping: threads still queued are read once, none more than twice, never more than two reads at a time', async (t) => {
  const g = await boot(49);
  t.after(g.close);
  g.upstream.state.messagesDelayMs = 100; // a sweep of 50 takes about ten seconds (each read, then as long a rest)
  g.upstream.resetMessagesInFlightMax();
  const before = g.upstream.messageReads.length;
  const watched = [P, ...g.kidIds];
  g.upstream.restart();
  await until(() => g.upstream.messageReads.length - before >= 6, 15_000); // the first sweep is under way …
  const readEarly = new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId));
  g.upstream.restart(); // … when the socket drops again; the second reconnect sweeps the same threads
  await until(() => new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)).size >= watched.length, 30_000);
  await new Promise((r) => setTimeout(r, 2500)); // the second sweep finishes too
  const reads = g.upstream.messageReads.slice(before);
  const per = new Map<string, number>();
  for (const r of reads) per.set(r.threadId, (per.get(r.threadId) ?? 0) + 1);
  t.diagnostic(`two overlapping reconnects, 50 watched threads: ${reads.length} message reads (${[...per.values()].filter((n) => n === 2).length} threads read twice), at most ${g.upstream.messagesInFlightMax()} in flight`);
  assert.ok(g.upstream.messagesInFlightMax() <= 2, `at most 2 in flight, saw ${g.upstream.messagesInFlightMax()}`);
  assert.ok([...per.values()].every((n) => n <= 2));
  assert.deepEqual(new Set(per.keys()), new Set(watched));
  // Threads that were still waiting for the first sweep when the second asked were read only once.
  assert.ok(watched.filter((id) => !readEarly.has(id)).some((id) => per.get(id) === 1));
});

test('the scheduler: asks in the same turn merge per thread; a read in flight gets at most one more; a sweep reads one at a time', async () => {
  let inFlight = 0;
  let most = 0;
  const reads: string[] = [];
  const upstream = {
    async json(_method: string, path: string) {
      reads.push(new URL(path, 'http://fake').searchParams.get('threadId')!);
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { messages: [], hasMore: false };
    },
  } as unknown as UpstreamClient;
  const intake = new MessageIntake({ upstream, store: new GatewayStore(), log: silentLog, fresh: () => {} });
  const ids = Array.from({ length: 20 }, (_, i) => `thread_demo_${i}`);
  await Promise.all([intake.catchUpAll(ids), intake.catchUpAll(ids), intake.catchUpAll(ids.slice(0, 5))]);
  assert.deepEqual([reads.length, new Set(reads).size, most], [20, 20, 1]); // each once, one at a time
  reads.length = 0;
  most = 0;
  const first = intake.catchUpAll(ids);
  await new Promise((r) => setTimeout(r, 60)); // a few read
  const doneOrRunning = new Set(reads);
  const second = intake.catchUpAll(ids);
  await Promise.all([first, second]);
  const per = new Map<string, number>();
  for (const id of reads) per.set(id, (per.get(id) ?? 0) + 1);
  assert.ok(most <= 2);
  assert.deepEqual(ids.map((id) => per.get(id)), ids.map((id) => (doneOrRunning.has(id) ? 2 : 1))); // read again only if it had started
  intake.stop();
});

test('a sweep goes on although the wall clock stands still: its rest ends with its timer, not with the clock', async (t) => {
  // Timers run on a monotonic clock and can fire a millisecond before Date.now() says they are due; a rest
  // that ended only when the clock said so could miss its turn and leave the sweep waiting for ever.
  const frozen = Date.now();
  t.mock.method(Date, 'now', () => frozen);
  let reads = 0;
  const upstream = {
    async json() {
      reads++;
      await new Promise((r) => setTimeout(r, 5));
      return { messages: [], hasMore: false };
    },
  } as unknown as UpstreamClient;
  const intake = new MessageIntake({ upstream, store: new GatewayStore(), log: silentLog, fresh: () => {} });
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`stalled after ${reads} reads`)), 3000)));
  try {
    await Promise.race([intake.catchUpAll(['thread_demo_a', 'thread_demo_b', 'thread_demo_c', 'thread_demo_d', 'thread_demo_e']), stalled]);
  } finally {
    clearTimeout(timer);
    intake.stop();
  }
  assert.equal(reads, 5);
});

test('one cap for every background read: a reconnect sweep, appended-id reads and finished turns together stay at two in flight', async (t) => {
  const g = await boot(29);
  t.after(g.close);
  g.upstream.state.messagesDelayMs = 100;
  g.upstream.resetMessagesInFlightMax();
  const before = g.upstream.messageReads.length;
  g.upstream.restart(); // a reconnect sweep of 30 threads …
  await until(() => g.upstream.messageReads.length - before >= 2, 15_000);
  await until(async () => (await g.upstream.roomSize(`thread:${g.kidIds.at(-1)}`)) > 0); // rooms joined again
  // … while appends arrive (bodies to read by id) and turns finish elsewhere.
  const appendedAt = Date.now();
  const appended = g.kidIds.slice(-5).map((id) => {
    const m = msg(id, 'opus55', Date.now(), { content: `示例：${id} 的新消息` });
    g.upstream.state.messages.get(id)!.push(m);
    g.upstream.io.to(`thread:${id}`).emit('thread_message_appended', { threadId: id, messageId: m.id, catId: 'opus55' });
    return m.id;
  });
  for (const id of g.kidIds.slice(0, 5)) g.upstream.io.to(`thread:${id}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: id, isFinal: true });
  await until(() => appended.every((id) => g.upstream.messageReads.slice(before).some((r) => r.messageIds?.includes(id) || r.limit === 30)), 30_000);
  await until(() => new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)).size >= 30, 30_000);
  await new Promise((r) => setTimeout(r, 1500));
  t.diagnostic(`mixed: ${g.upstream.messageReads.length - before} message reads, at most ${g.upstream.messagesInFlightMax()} in flight`);
  assert.ok(g.upstream.messagesInFlightMax() <= 2, `at most 2 in flight overall, saw ${g.upstream.messagesInFlightMax()}`);
  // The sweep (30 threads, each read then as long a rest) is still going when the appended threads, last
  // in its order, are read: what an event asked for does not wait for the sweep.
  const reads = g.upstream.messageReads.slice(before);
  const lastSweepRead = Math.max(...reads.map((r) => r.startedAt));
  for (const id of g.kidIds.slice(-5)) {
    const first = reads.find((r) => r.threadId === id && r.startedAt >= appendedAt)!;
    assert.ok(first.startedAt - appendedAt < 1500, `${id} read ${first.startedAt - appendedAt} ms after its append`);
  }
  assert.ok(lastSweepRead - appendedAt > 2500, `the sweep ended ${lastSweepRead - appendedAt} ms after the appends`);
});
