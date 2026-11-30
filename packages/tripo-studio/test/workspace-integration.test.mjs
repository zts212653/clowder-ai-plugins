import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workspaceClient } from '../plugins/tripo-studio/runtime/workspace-client.mjs';
import { workspaceSession } from '../plugins/tripo-studio/extension/workspace-session.mjs';
import { applyBrowserAuthorization } from '../plugins/tripo-studio/extension/browser-authorization.mjs';

async function fixture(
  t,
  receipt = { modelId: '11111111-1111-4111-8111-111111111111' },
) {
  const root = await mkdtemp(join(tmpdir(), 'tripo-submit-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = join(root, 'jobs'),
    image = join(root, 'front.png');
  await writeFile(
    image,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const local = {},
    session = {},
    tabs = new Map();
  const area = (stored) => ({
    get: async (key) =>
      key === null
        ? structuredClone(stored)
        : { [key]: structuredClone(stored[key]) },
    set: async (value) => Object.assign(stored, structuredClone(value)),
    remove: async (keys) => {
      for (const key of [keys].flat()) delete stored[key];
    },
  });
  const snapshot = {
    loggedIn: true,
    pageUrl: 'https://studio.tripo3d.ai/workspace/generate',
    privacy: 'Private',
    model: 'P2.0',
    generationLabel: 'Generate 100',
    creditCost: 100,
    quantity: 1,
    canSubmit: true,
    imageSlots: [{}],
  };
  let nextId = 10,
    clicks = 0;
  const operations = [];
  const chrome = {
    storage: { local: area(local), session: area(session) },
    permissions: { contains: async () => true },
    tabs: {
      query: async () => [...tabs.values()],
      get: async (id) => {
        if (!tabs.has(id)) throw new Error('No tab');
        return { ...tabs.get(id) };
      },
      create: async (options) => {
        const tab = { ...options, id: nextId++ };
        tabs.set(tab.id, tab);
        return tab;
      },
      remove: async (id) => {
        tabs.delete(id);
      },
    },
    scripting: {
      executeScript: async ({ target, args: [command] }) => {
        assert.ok(tabs.has(target.tabId));
        operations.push(command.kind);
        if (command.kind !== 'submit')
          return [{ result: structuredClone(snapshot) }];
        const key = Object.keys(local).find((key) =>
          key.startsWith('submission:'),
        );
        assert.ok(
          key,
          'extension persists an attempt before the Generate click',
        );
        const recorded = JSON.parse(
          await readFile(
            join(jobs, `${key.slice('submission:'.length)}.json`),
            'utf8',
          ),
        );
        assert.equal(
          recorded.state,
          'submitting',
          'Host persists its attempt before crossing the browser boundary',
        );
        clicks++;
        return [{ result: { receipt } }];
      },
    },
  };
  const foreground = async () => ({
    focusedWindowId: 1,
    activeTabs: [{ windowId: 1, tabId: 1 }],
  });
  await applyBrowserAuthorization(
    { op: 'grant-workspace' },
    chrome,
    foreground,
  );
  let run = workspaceSession(chrome, foreground, {});
  const options = { root: jobs, bridge: (_op, { payload }) => run(payload) };
  const client = workspaceClient(options);
  const input = {
    job_key: 'accepted-prop-once',
    approved_source_ref: 'approved-test-task',
    images: { front: image },
    settings: { mode: 'Smart Mesh', privacy: 'Private' },
  };
  return {
    client,
    snapshot,
    operations,
    clicks: () => clicks,
    prepare: (active = client) => active.prepare(input),
    restartClient: () => workspaceClient(options),
    closeTab: () => tabs.clear(),
    restartWorker: () => {
      run = workspaceSession(chrome, foreground, {});
    },
    restartBrowser: () => {
      tabs.clear();
      for (const key of Object.keys(session)) delete session[key];
      run = workspaceSession(chrome, foreground, {});
    },
  };
}

test('real client + session prepare/submit use the persisted job identity and click exactly once', async (t) => {
  const f = await fixture(t),
    prepared = await f.prepare();
  const result = await f.client.submit(prepared.jobId, prepared.digest);
  assert.equal(result.state, 'submitted');
  assert.equal(f.clicks(), 1);
  await assert.rejects(
    f.client.submit(prepared.jobId, prepared.digest),
    /ALREADY_ATTEMPTED/,
  );
  assert.equal((await f.prepare()).state, 'submitted');
  assert.equal(f.clicks(), 1);
});

for (const [name, expire] of [
  ['closed work tab', (f) => f.closeTab()],
  ['browser restart', (f) => f.restartBrowser()],
  ['worker restart', (f) => f.restartWorker()],
  [
    'changed form',
    (f) => {
      f.snapshot.privacy = 'Public';
    },
  ],
])
  test(`${name} before submit leaves the job prepared and permits reprepare with the same key`, async (t) => {
    const f = await fixture(t),
      prepared = await f.prepare();
    expire(f);
    await assert.rejects(f.client.submit(prepared.jobId, prepared.digest));
    assert.equal((await f.client.read(prepared.jobId)).state, 'prepared');
    assert.equal(f.clicks(), 0);
    f.snapshot.privacy = 'Private';
    const again = await f.prepare();
    assert.equal(again.state, 'prepared');
    assert.equal(again.jobId, prepared.jobId);
    assert.equal(
      (await f.client.submit(again.jobId, again.digest)).state,
      'submitted',
    );
    assert.equal(f.clicks(), 1);
  });

test('a lost receipt retains unknown across client restart and never permits another preparation or click', async (t) => {
  const f = await fixture(t, null),
    prepared = await f.prepare();
  assert.equal(
    (await f.client.submit(prepared.jobId, prepared.digest)).state,
    'submission_unknown',
  );
  assert.equal(f.clicks(), 1);
  const before = f.operations.length;
  f.restartWorker();
  const restarted = f.restartClient();
  assert.equal((await f.prepare(restarted)).state, 'submission_unknown');
  assert.equal(f.operations.length, before);
  await assert.rejects(
    restarted.submit(prepared.jobId, prepared.digest),
    /ALREADY_ATTEMPTED/,
  );
  assert.equal(f.operations.length, before);
  assert.equal(f.clicks(), 1);
});
