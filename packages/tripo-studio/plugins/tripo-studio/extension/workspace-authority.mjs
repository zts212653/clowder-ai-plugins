import { isWorkspaceUrl } from '../runtime/workspace-contract.mjs';

const permission = {
  origins: ['https://studio.tripo3d.ai/*'],
  permissions: ['downloads'],
};
const sameAuthority = (a, b) => !!a?.authority && a.authority === b?.authority;
const sameTab = (a, b) =>
  sameAuthority(a, b) && a.tabId === b?.tabId && a.leaseId === b?.leaseId;

export async function workspaceAuthorization(chromeApi) {
  const { workspaceGrant } =
    await chromeApi.storage.local.get('workspaceGrant');
  if (!workspaceGrant?.authority) throw new Error('GENERATION_NOT_AUTHORIZED');
  if (!(await chromeApi.permissions.contains(permission)))
    throw new Error('CHROME_PERMISSION_REQUIRED');
  return workspaceGrant;
}

export async function workspaceAuthorized(chromeApi) {
  try {
    await workspaceAuthorization(chromeApi);
    return true;
  } catch (error) {
    if (
      ['GENERATION_NOT_AUTHORIZED', 'CHROME_PERMISSION_REQUIRED'].includes(
        error.message,
      )
    )
      return false;
    throw error;
  }
}

async function currentTab(chromeApi, lease) {
  if (!Number.isInteger(lease?.tabId)) return null;
  try {
    const tab = await chromeApi.tabs.get(lease.tabId);
    return isWorkspaceUrl(tab.pendingUrl ?? tab.url) ? tab : null;
  } catch {
    return null;
  }
}

// local keeps the owner's authorization; session keeps only this browser run's
// work tab. Chrome may reuse tab ids after a browser restart, so a persisted
// local tabId (including the 0.2.1 format) must never identify an owner tab.
export async function openWorkspace(chromeApi) {
  const authority = await workspaceAuthorization(chromeApi);
  const { workspaceTab } = await chromeApi.storage.session.get('workspaceTab');
  if (
    sameAuthority(workspaceTab, authority) &&
    (await currentTab(chromeApi, workspaceTab))
  )
    return workspaceTab;

  const tab = await chromeApi.tabs.create({
    url: 'https://studio.tripo3d.ai/workspace/generate',
    active: false,
  });
  const lease = {
    authority: authority.authority,
    tabId: tab.id,
    leaseId: crypto.randomUUID(),
  };
  try {
    if (!sameAuthority(await workspaceAuthorization(chromeApi), authority))
      throw new Error('AUTHORIZATION_REVOKED');
    await chromeApi.storage.session.set({ workspaceTab: lease });
    await assertLease(chromeApi, lease);
    return lease;
  } catch (error) {
    await chromeApi.tabs.remove(tab.id).catch(() => {});
    const saved = (await chromeApi.storage.session.get('workspaceTab'))
      .workspaceTab;
    if (sameTab(saved, lease))
      await chromeApi.storage.session.remove('workspaceTab');
    throw error;
  }
}

// A fence never recreates a tab. A changed lease invalidates the current upload
// or preview, including when revocation races an in-flight page operation.
async function assertLease(chromeApi, lease) {
  const authority = await workspaceAuthorization(chromeApi);
  const { workspaceTab } = await chromeApi.storage.session.get('workspaceTab');
  if (!sameAuthority(authority, lease) || !sameTab(workspaceTab, lease))
    throw new Error('AUTHORIZATION_REVOKED');
}

export async function assertWorkspace(chromeApi, lease) {
  await assertLease(chromeApi, lease);
  if (!(await currentTab(chromeApi, lease)))
    throw new Error('AUTHORIZED_WORKSPACE_CHANGED');
}

export async function readyWorkspace(chromeApi, lease) {
  for (let attempt = 0; attempt < 50; attempt++) {
    await assertWorkspace(chromeApi, lease);
    const tab = await chromeApi.tabs.get(lease.tabId);
    if (isWorkspaceUrl(tab.url) && !tab.pendingUrl && tab.status !== 'loading')
      return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('STUDIO_UI_NOT_READY');
}

export async function revokeWorkspace(chromeApi) {
  const { workspaceGrant } =
    await chromeApi.storage.local.get('workspaceGrant');
  const { workspaceTab } = await chromeApi.storage.session.get('workspaceTab');
  await chromeApi.storage.local.remove('workspaceGrant');
  await chromeApi.storage.session.remove('workspaceTab');
  if (
    sameAuthority(workspaceGrant, workspaceTab) &&
    (await currentTab(chromeApi, workspaceTab))
  )
    await chromeApi.tabs.remove(workspaceTab.tabId);
}
