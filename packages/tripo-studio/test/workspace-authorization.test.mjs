import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBrowserAuthorization } from '../plugins/tripo-studio/extension/browser-authorization.mjs';
import { workspaceSession } from '../plugins/tripo-studio/extension/workspace-session.mjs';

function fixture() {
  const local = {},
    session = {};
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
  const owner = {
    id: 1,
    url: 'https://studio.tripo3d.ai/workspace/generate',
    active: true,
  };
  const tabs = new Map([[owner.id, owner]]);
  const dispatched = [],
    created = [],
    removed = [];
  let nextId = 10,
    permission = true;
  const foreground = async () => ({
    focusedWindowId: 1,
    activeTabs: [{ windowId: 1, tabId: 1 }],
  });
  const chrome = {
    storage: { local: area(local), session: area(session) },
    permissions: {
      contains: async () => permission,
      remove: async () => {
        permission = false;
      },
    },
    tabs: {
      query: async () => [...tabs.values()],
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
        return { ...tabs.get(id) };
      },
      create: async (options) => {
        const tab = { ...options, id: nextId++ };
        tabs.set(tab.id, tab);
        created.push(tab);
        return tab;
      },
      remove: async (id) => {
        removed.push(id);
        tabs.delete(id);
      },
    },
    scripting: {
      executeScript: async ({ target }) => {
        dispatched.push(target.tabId);
        return [
          {
            result: {
              loggedIn: true,
              pageUrl: 'https://studio.tripo3d.ai/workspace/generate',
              imageSlots: [],
            },
          },
        ];
      },
    },
  };
  return {
    chrome,
    local,
    session,
    tabs,
    owner,
    created,
    removed,
    dispatched,
    grant: () =>
      applyBrowserAuthorization({ op: 'grant-workspace' }, chrome, foreground),
    run: () => workspaceSession(chrome, foreground, {}),
    revokePermission: () => {
      permission = false;
    },
  };
}

test('closing the plugin work tab preserves authority and recreates an inactive tab on the next request', async () => {
  const f = fixture();
  await f.grant();
  const authority = f.local.workspaceGrant.authority;
  f.tabs.delete(f.created[0].id);
  await f.run()({ kind: 'inspect' });
  assert.equal(f.local.workspaceGrant.authority, authority);
  assert.equal(f.created.length, 2);
  assert.equal(f.created[1].active, false);
  assert.deepEqual(f.dispatched, [f.created[1].id]);
  assert.equal(f.tabs.get(1), f.owner);
});

test('a browser restart never reuses the old tab id as authority for an owner tab', async () => {
  const f = fixture();
  await f.grant();
  const oldId = f.created[0].id;
  for (const key of Object.keys(f.session)) delete f.session[key];
  f.tabs.set(oldId, { id: oldId, active: true, url: f.owner.url });
  await f.run()({ kind: 'inspect' });
  assert.equal(f.created.length, 2);
  assert.deepEqual(f.dispatched, [f.created[1].id]);
  assert.equal(f.tabs.get(oldId).active, true);
  await applyBrowserAuthorization({ op: 'downgrade' }, f.chrome);
  assert.equal(f.tabs.has(oldId), true);
  assert.equal(f.local.workspaceGrant, undefined);
  await assert.rejects(
    f.run()({ kind: 'inspect' }),
    /GENERATION_NOT_AUTHORIZED/,
  );
});

test('a legacy persisted grant survives migration without trusting its old tab id', async () => {
  const f = fixture();
  f.local.workspaceGrant = {
    tabId: 1,
    authority: 'legacy-grant',
    grantedAt: '2026-11-30T00:00:00Z',
  };
  await f.run()({ kind: 'inspect' });
  assert.equal(f.local.workspaceGrant.authority, 'legacy-grant');
  assert.equal(f.created.length, 1);
  assert.deepEqual(f.dispatched, [f.created[0].id]);
  assert.equal(f.tabs.get(1), f.owner);
});

test('service-worker restart retains the browser-session work tab and explicit revocation ends authority', async () => {
  const f = fixture();
  await f.grant();
  await f.run()({ kind: 'inspect' });
  await f.run()({ kind: 'inspect' });
  assert.equal(f.created.length, 1);
  await applyBrowserAuthorization({ op: 'downgrade' }, f.chrome);
  assert.equal(f.local.workspaceGrant, undefined);
  await assert.rejects(
    f.run()({ kind: 'inspect' }),
    /GENERATION_NOT_AUTHORIZED/,
  );
  assert.equal(f.created.length, 1);
});

test('Chrome permission revocation stops persisted generation authority before page dispatch', async () => {
  const f = fixture();
  await f.grant();
  f.revokePermission();
  await assert.rejects(
    f.run()({ kind: 'inspect' }),
    /CHROME_PERMISSION_REQUIRED/,
  );
  assert.equal(f.dispatched.length, 0);
});

test('revocation during tab creation cannot resurrect the grant or leave an untracked work tab', async () => {
  const f = fixture();
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async (options) => {
    const tab = await create(options);
    await applyBrowserAuthorization({ op: 'downgrade' }, f.chrome);
    return tab;
  };
  await assert.rejects(f.grant(), /GENERATION_NOT_AUTHORIZED/);
  assert.equal(f.local.workspaceGrant, undefined);
  assert.equal(f.session.workspaceTab, undefined);
  assert.deepEqual(f.removed, [f.created[0].id]);
  assert.equal(f.tabs.get(1), f.owner);
});

test('revocation during a page operation rejects its late result without creating another tab', async () => {
  const f = fixture();
  await f.grant();
  const execute = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async (command) => {
    const result = await execute(command);
    await applyBrowserAuthorization({ op: 'downgrade' }, f.chrome);
    return result;
  };
  await assert.rejects(
    f.run()({ kind: 'inspect' }),
    /GENERATION_NOT_AUTHORIZED/,
  );
  assert.equal(f.created.length, 1);
  assert.equal(f.session.workspaceTab, undefined);
});
