import { MAX_TABS, parseModelPage } from '../runtime/contract.mjs';
import { openWorkspace, revokeWorkspace } from './workspace-authority.mjs';

export async function applyBrowserAuthorization(
  message,
  chromeApi,
  foreground,
) {
  if (message?.op === 'grant') {
    if (
      !(await chromeApi.permissions.contains({
        origins: ['https://studio.tripo3d.ai/*'],
      }))
    )
      throw new Error('CHROME_PERMISSION_REQUIRED');
    const tabs = await chromeApi.tabs.query({
      url: 'https://studio.tripo3d.ai/3d-model/*',
    });
    const batch = tabs.flatMap((tab) => {
      try {
        return [{ tabId: tab.id, ...parseModelPage(tab.url) }];
      } catch {
        return [];
      }
    });
    if (!batch.length || batch.length > MAX_TABS)
      throw new Error('OPEN_1_TO_8_MODEL_PAGES');
    await chromeApi.storage.local.set({ grants: batch, lastRead: null });
  } else if (message?.op === 'grant-workspace') {
    if (
      !(await chromeApi.permissions.contains({
        origins: ['https://studio.tripo3d.ai/*'],
        permissions: ['downloads'],
      }))
    )
      throw new Error('CHROME_PERMISSION_REQUIRED');
    await revokeWorkspace(chromeApi);
    const before = await foreground(chromeApi);
    await chromeApi.storage.local.set({
      workspaceGrant: {
        authority: crypto.randomUUID(),
        grantedAt: new Date().toISOString(),
      },
    });
    await openWorkspace(chromeApi);
    const after = await foreground(chromeApi);
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new Error('FOREGROUND_CHANGED');
  } else if (message?.op === 'downgrade') {
    await revokeWorkspace(chromeApi);
  } else if (message?.op === 'revoke') {
    await revokeWorkspace(chromeApi);
    await chromeApi.storage.local.remove(['grants', 'lastRead']);
    await chromeApi.permissions.remove({
      origins: ['https://studio.tripo3d.ai/*'],
      permissions: ['downloads'],
    });
  } else if (message?.op !== 'status') throw new Error('INVALID_OPERATION');
}
