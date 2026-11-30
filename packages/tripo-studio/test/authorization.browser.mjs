import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prepareHelper } from '../plugins/tripo-studio/runtime/install.mjs';

const require = createRequire(
  new URL('../../companion/package.json', import.meta.url),
);
const { chromium } = require('playwright');
const root = await mkdtemp(join(tmpdir(), 'tripo-authorization-browser-'));
const source = join(root, 'source', 'tripo-studio');
const home = join(root, 'home');
const profile = join(root, 'profile');
let browser;
try {
  await cp(resolve(import.meta.dirname, '../plugins'), join(root, 'source'), {
    recursive: true,
  });
  const manifestPath = join(source, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  // This disposable extension copy pregrants the Chrome permission fixture.
  // All production modules remain byte-identical; no owner profile is opened.
  manifest.permissions.push('downloads');
  manifest.host_permissions = manifest.optional_host_permissions;
  delete manifest.optional_permissions;
  delete manifest.optional_host_permissions;
  manifest.background.service_worker = 'authorization-test-worker.mjs';
  await writeFile(
    join(source, manifest.background.service_worker),
    `
import { workspaceSession } from './extension/workspace-session.mjs';
import { foreground } from './extension/background.mjs';
globalThis.fixtureWorkspace = workspaceSession(chrome, foreground, {});
`,
  );
  await writeFile(manifestPath, JSON.stringify(manifest));
  const receipt = await prepareHelper({ home, source });
  const extension = receipt.artifact.extensionDirectory;
  assert.equal(extension, join(home, '.cat-cafe/tripo-studio/chrome-extension'));
  const launch = async () => {
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: true,
      offline: true,
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    });
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent('serviceworker'));
    const popup = await context.newPage();
    await popup.goto(
      `chrome-extension://${new URL(worker.url()).host}/extension/popup.html`,
    );
    return { context, worker, popup };
  };
  const navigate = (worker) =>
    worker.evaluate(() =>
      globalThis.fixtureWorkspace({ kind: 'navigate', page: 'generate' }),
    );
  const state = (worker) =>
    worker.evaluate(async () => ({
      grant: (await chrome.storage.local.get('workspaceGrant')).workspaceGrant,
      mode: (await chrome.storage.local.get('popupMode')).popupMode,
      attempt: (await chrome.storage.local.get('submission:reload-fixture'))['submission:reload-fixture'],
      version: chrome.runtime.getManifest().version,
      tab: (await chrome.storage.session.get('workspaceTab')).workspaceTab,
      active: (await chrome.tabs.query({ active: true })).map(({ id }) => id),
    }));
  let current = await launch();
  browser = current.context;
  const grant = await current.popup.evaluate(() =>
    chrome.runtime.sendMessage({ op: 'grant-workspace' }),
  );
  assert.equal(grant.workspaceAuthorized, true, JSON.stringify(grant));
  const first = await state(current.worker);
  await current.worker.evaluate(
    async (id) => chrome.tabs.remove(id),
    first.tab.tabId,
  );
  const observed = await navigate(current.worker);
  const recreated = await state(current.worker);
  assert.equal(recreated.grant.authority, first.grant.authority);
  assert.notEqual(recreated.tab.leaseId, first.tab.leaseId);
  assert.deepEqual(recreated.active, first.active);
  assert.equal(observed.foregroundUnchanged, true);
  assert.equal(observed.state, 'loading');

  // Upgrade the files at the loaded physical path, then perform Chrome's native
  // extension reload. Only this disposable offline profile is involved.
  await current.popup.locator('input[name=mode][value=workspace]').check();
  await current.worker.evaluate(() => chrome.storage.local.set({
    'submission:reload-fixture': { state: 'submission_unknown', at: '2026-11-30T00:00:00Z' },
  }));
  const beforeReload = await state(current.worker);
  assert.equal(beforeReload.mode, 'workspace');
  manifest.version = '99.0.1';
  await writeFile(manifestPath, JSON.stringify(manifest));
  const update = await prepareHelper({ home, source });
  assert.equal(update.artifact.extensionDirectory, extension);
  assert.equal(update.artifact.extensionId, receipt.artifact.extensionId);
  assert.notEqual(update.artifact.versionedDirectory, receipt.artifact.versionedDirectory);
  const manager = await browser.newPage();
  await manager.goto('chrome://extensions/');
  await manager.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await manager.locator(`extensions-item#${receipt.artifact.extensionId} #dev-reload-button`).click();
  await manager.waitForFunction(async (id) => {
    const installed = (await chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true }))
      .find((item) => item.id === id);
    return installed?.state === 'ENABLED' && installed.version === '99.0.1';
  }, receipt.artifact.extensionId);
  current.popup = await browser.newPage();
  await current.popup.goto(`chrome-extension://${receipt.artifact.extensionId}/extension/popup.html`);
  current.worker = browser.serviceWorkers().find((worker) => worker !== current.worker)
    ?? await browser.waitForEvent('serviceworker', { predicate: (worker) => worker !== current.worker });
  await manager.close();
  const reloaded = await state(current.worker);
  assert.equal(new URL(current.worker.url()).host, receipt.artifact.extensionId);
  assert.equal(reloaded.version, '99.0.1');
  assert.equal(reloaded.grant.authority, beforeReload.grant.authority);
  assert.equal(reloaded.mode, 'workspace');
  assert.deepEqual(reloaded.attempt, beforeReload.attempt);
  assert.equal(reloaded.tab, undefined, 'Chrome reload clears only the session lease');
  await current.popup.locator('input[name=mode][value=workspace]:checked').waitFor();
  assert.equal(await current.popup.locator('#status').textContent(), '生成与导出 · 已授权');

  await browser.close();
  current = await launch();
  browser = current.context;
  const restarted = await state(current.worker);
  assert.equal(restarted.grant.authority, first.grant.authority);
  assert.equal(
    restarted.tab,
    undefined,
    'Chrome clears session leases on browser restart',
  );
  await navigate(current.worker);
  const restored = await state(current.worker);
  assert.equal(restored.grant.authority, first.grant.authority);
  assert.notEqual(restored.tab.leaseId, recreated.tab.leaseId);
  assert.deepEqual(restored.active, restarted.active);
  assert.equal(
    (
      await current.worker.evaluate(
        async (id) => chrome.tabs.get(id),
        restored.tab.tabId,
      )
    ).active,
    false,
  );
  await current.popup.evaluate(() =>
    chrome.runtime.sendMessage({ op: 'downgrade' }),
  );
  assert.equal((await state(current.worker)).grant, undefined);
  await assert.rejects(navigate(current.worker), /GENERATION_NOT_AUTHORIZED/);
  console.log(
    JSON.stringify({
      result: 'pass',
      browser: 'isolated headless Chromium',
      coverage: [
        'closed work-tab recovery',
        'same physical path update and native Chrome extension reload',
        'reload retains extension ID, grant, selected mode and submission history',
        'real Chrome restart preserves grant and clears lease',
        'inactive replacement tab',
        'explicit revocation',
      ],
      permissionFixture: 'pregranted only in disposable manifest copy',
      supplierGeneration: false,
      ownerChromeTouched: false,
    }),
  );
} finally {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}
