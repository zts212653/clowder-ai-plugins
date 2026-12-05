// The home data copy and Not now (protocol v1, "Home"). All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HomeData } from '../src/model/home-data.ts';
import { HomeDataSync } from '../src/state/home-data-sync.ts';
import { GatewayStore } from '../src/state/store.ts';
import type { UpstreamClient } from '../src/upstream/http.ts';
import { hostStar } from './fake-upstream.ts';
import { silentLog } from './helpers.ts';

const AT = 1_795_960_000_000;

const body = (waitingIds: string[]) => ({
  v: 1,
  generatedAt: AT,
  allCount: 1,
  stars: [hostStar('thread_demo_a', 1)],
  waiting: waitingIds.map((id) => ({ id, kind: 'mention', threadId: 'thread_demo_a', messageId: `msg_${id}`, catId: null, line: '示例', text: '示例', at: AT })),
});

test('a read that started before a Not now cannot bring the snoozed item back, even before the gateway had a copy', async () => {
  const store = new GatewayStore();
  let answer!: (value: unknown) => void;
  const upstream = {
    json: (method: string, path: string) => {
      assert.deepEqual([method, path.split('?')[0]], ['GET', '/api/home/constellation']);
      return new Promise((resolve) => (answer = resolve));
    },
  } as unknown as UpstreamClient;
  const sync = new HomeDataSync({ upstream, store, log: silentLog, changed: () => {} });
  try {
    const read = sync.refresh(); // the gateway just started: no copy yet, this read is in flight
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(store.homeData, null);
    sync.snoozed(['waiting-a']); // the host took the Not now meanwhile
    answer(body(['waiting-a', 'waiting-b'])); // the read answers with what it saw before
    await read;
    const returned = ((store.homeData as HomeData | null)?.waiting ?? []).map((w) => w.id).filter((id) => id === 'waiting-a');
    assert.deepEqual(returned, []);
  } finally {
    sync.stop();
  }
});
