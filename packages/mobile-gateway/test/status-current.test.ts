// A status event is what the conversation shows when it goes out (review of #340, round 10). Two cats
// run in one conversation; a message from the other cat can make it the one the conversation shows
// (the lead is the cat that said the most), with no activity of its own. Made-up data (public repository).
import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { call, events, until } from './https-client.ts';
import { boot, MAIN, msg, state } from './integration-world.ts';

const LEAD = 'opus55';
const HELPER = 'gemini-neon';

/** MAIN with two cats that said one thing each and both run now. */
async function twoCats() {
  const fake = state();
  fake.messages.set(MAIN, [
    ...fake.messages.get(MAIN)!.filter((m) => m.type === 'user'),
    msg(MAIN, LEAD, Date.now() - 10_000),
    msg(MAIN, HELPER, Date.now() - 9_000),
  ]);
  const thread = fake.threads.find((t) => t.id === MAIN)!;
  thread.participants = [LEAD, HELPER];
  fake.executions.push(
    { executionId: 'exec_demo_helper', turnInvocationId: 'inv_demo_helper', threadId: MAIN, catId: HELPER, startedAt: Date.now() - 3_000, cancelability: { state: 'cancelable' } },
    { executionId: 'exec_demo_lead', turnInvocationId: 'inv_demo_lead', threadId: MAIN, catId: LEAD, startedAt: Date.now() - 2_000, cancelability: { state: 'cancelable' } },
  );
  const g = await boot(fake);
  const { code } = await new DeviceRegistry(g.storage).createPairCode();
  const key = (await call(g.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Demo watch', platform: 'watchos' } })).body.deviceKey as string;
  await until(async () => (await g.upstream.roomSize(`thread:${MAIN}`)) > 0, 10_000);
  const sse = events(g.port, key);
  await new Promise((r) => setTimeout(r, 150));
  await call(g.port, 'POST', '/v1/focus', { key, body: { conversationId: MAIN } });
  // 800 ms after it connects the gateway reads the running executions once more, and that read checks
  // every watched status. Let it pass, so only what a test does decides which status goes out.
  await until(() => g.upstream.executionReads() >= 2, 10_000);
  await new Promise((r) => setTimeout(r, 100));
  const room = g.upstream.io.to(`thread:${MAIN}`);
  const say = (catId: string, content: string, run: string) =>
    room.emit('agent_message', { type: 'status', threadId: MAIN, catId, invocationId: run, content });
  const statusIs = (text: string) => sse.waitFor((e) => e.event === 'status' && e.data.conversationId === MAIN && e.data.status.text === text, 10_000);
  const homeShows = (text: string) =>
    sse.waitFor((e) => e.event === 'home' && e.data.stars.find((star: { id: string }) => star.id === MAIN)?.status.text === text, 10_000);
  /** The helper says something while still running: it has said the most now. */
  const helperSpeaks = () => {
    const progress = msg(MAIN, HELPER, Date.now(), { content: '示例：还在跑，先报个进度' });
    g.upstream.state.messages.get(MAIN)!.push(progress);
    room.emit('thread_message_appended', { threadId: MAIN, messageId: progress.id });
  };
  const statuses = () => sse.list().filter((e) => e.event === 'status' && e.data.conversationId === MAIN).map((e) => e.data.status.text as string);
  const lastStatus = () => statuses().at(-1);
  const shownNow = async () => (await call(g.port, 'GET', `/v1/conversations/${MAIN}`, { key })).body.conversation.status.text as string;
  const close = async () => {
    sse.close();
    await g.close();
  };
  return { say, statusIs, homeShows, helperSpeaks, statuses, lastStatus, shownNow, close };
}

test('a status waiting out the throttle goes out as the conversation is then, not as it was when it waited', async () => {
  const w = await twoCats();
  try {
    w.say(HELPER, 'helper working', 'exec_demo_helper');
    await w.statusIs('helper working');
    // A home just went out, so the next one waits at least 2 s: the throttle's window ends first, and
    // nothing but the throttle itself decides what the held-back status says.
    await w.homeShows('helper working');
    w.say(LEAD, 'lead initial', 'exec_demo_lead');
    w.say(LEAD, 'lead pending', 'exec_demo_lead'); // held back by the throttle
    w.helperSpeaks(); // the helper is the lead now
    await new Promise((r) => setTimeout(r, 3_000));
    assert.equal(await w.shownNow(), 'helper working');
    assert.equal(w.lastStatus(), 'helper working', 'the last status event is what the conversation shows');
    // The gateway takes the message in well inside the window (a local read), so by the window's end the
    // held-back status is overtaken: it never goes out, not even for the moment before the next home.
    assert.ok(!w.statuses().includes('lead pending'), `went out: ${JSON.stringify(w.statuses())}`);
  } finally {
    await w.close();
  }
});

test('another cat becoming the lead through a message, with no activity, sends its status', async () => {
  const w = await twoCats();
  try {
    w.say(HELPER, 'helper working', 'exec_demo_helper');
    await w.statusIs('helper working');
    await new Promise((r) => setTimeout(r, 1_200));
    w.say(LEAD, 'lead working', 'exec_demo_lead');
    await w.statusIs('lead working');
    await new Promise((r) => setTimeout(r, 1_200)); // nothing waits in the throttle
    w.helperSpeaks();
    await new Promise((r) => setTimeout(r, 3_000));
    assert.equal(await w.shownNow(), 'helper working');
    assert.equal(w.lastStatus(), 'helper working', 'a device not shown this conversation on home still hears it');
  } finally {
    await w.close();
  }
});
