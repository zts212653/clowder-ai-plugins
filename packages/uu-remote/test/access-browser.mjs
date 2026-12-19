// Optional Chromium smoke. Requires Playwright and its Chromium browser. No LAN or provider access.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createGateway } from '../runtime/access/gateway.js';
import { workspaceEntry } from '../runtime/access/workspace.js';
import { accessKey } from '../runtime/access/access-key.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'access-ui-'));
const key = accessKey({ dir }, join(dir, 'key.json'));
const errors = [],
  calls = [];
const service = {
  async dispatchRpc(op, payload) {
    calls.push({ op, payload });
    return { threads: [], decisions: [], cats: [], activeThread: { id: 'demo', title: '手机验证', messages: [] } };
  },
};
const gateway = createGateway(
  { dir },
  join(root, 'runtime/access'),
  workspaceEntry(service, read('ui/remote.css'), read('ui/remote.js')),
  {
    key,
    deviceFile: join(dir, 'devices.json'),
    changed() {},
  },
);
const browser = await chromium.launch();
const shots = process.env.ACCESS_SHOTS;
const shot = async (page, name) => {
  if (shots) await page.screenshot({ path: join(shots, name + '.png') });
};
try {
  const origin = await gateway.listen(0);
  const desktop = await browser.newPage({ viewport: { width: 900, height: 820 } });
  const phone = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  for (const page of [desktop, phone]) {
    page.setDefaultTimeout(5500);
    page.on('pageerror', (error) => errors.push(error.message));
  }
  desktop.on('dialog', (dlg) => dlg.accept());
  const status = () => ({
    active: !!gateway.origin(),
    channel: { kind: 'lan' },
    origin: gateway.origin(),
    devices: gateway.devices.list(),
    pending: gateway.devices.pendingId(),
    port: 48126,
  });
  await desktop.route('**/*', async (route) => {
    const req = route.request();
    if (req.isNavigationRequest())
      return route.fulfill({
        contentType: 'text/html',
        body: '<!DOCTYPE html><button data-entry="plugin:official.uu-remote/uu-remote-guide">带猫出门</button>',
      });
    if (req.method() === 'GET') return route.fulfill({ json: { csrfToken: 'test', plugin: {} } });
    const { op, payload } = req.postDataJSON();
    let result;
    switch (op) {
      case 'access-status':
        break;
      case 'access-lan':
        result = [{ name: 'Wi-Fi', address: '192.168.1.10' }];
        break;
      case 'access-cloud':
        result = { status: 'login' };
        break;
      case 'access-start':
        assert.equal(payload.address, '192.168.1.10');
        gateway.publish(origin);
        break;
      case 'access-pair':
        result = gateway.devices.start(origin);
        break;
      case 'access-cancel':
        gateway.devices.cancel();
        break;
      case 'access-revoke':
        gateway.devices.revoke(payload.id);
        break;
      case 'access-stop':
        gateway.publish();
        break;
      case 'onboarding-status':
        result = { currentStep: 1 };
        break;
      case 'onboarding-wechat-inspect':
        result = {};
        break;
      default:
        errors.push(op);
    }
    await route.fulfill({ json: { ok: true, result: result ?? status() } });
  });
  await desktop.goto('https://clowder.invalid/');
  for (const f of ['uu-onboarding.css', 'remote-access.css'])
    await desktop.addStyleTag({ content: read('console/components/' + f) });
  for (const f of ['03-onboarding.js', '04-access.js'])
    await desktop.addScriptTag({ content: read('console/components/' + f) });
  await desktop.locator('[data-entry]').click();
  const click = (id) => desktop.locator('[data-do="' + id + '"]').click();
  await desktop.locator('[data-do=lan]').waitFor();
  await shot(desktop, 'chooser');
  await click('named');
  await desktop.getByText(/cloudflared tunnel login/).waitFor();
  await click('server');
  await desktop.locator('[data-field=command]').waitFor();
  await desktop.setViewportSize({ width: 360, height: 760 });
  await desktop.emulateMedia({ colorScheme: 'dark' });
  await shot(desktop, 'server');
  assert.equal(await desktop.locator('.ca-body').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await click('lan');
  await click('start');
  await click('pair');
  const code = await desktop.locator('.ca-pair code').innerText();
  await shot(desktop, 'pair-desktop');
  await phone.goto(origin);
  await phone.waitForURL('**/pair');
  await phone.fill('#code', code);
  await shot(phone, 'pair-phone');
  await phone.locator('button[type=submit]').click();
  await phone.getByText('手机验证', { exact: true }).waitFor();
  await shot(phone, 'workbench');
  assert.equal(await phone.getByText('UU指南').count(), 0);
  await phone.locator('.composer-trigger').click();
  await phone.fill('#top-composer-input', '测试输入');
  assert.equal(await phone.getByText('⌨️ Win键盘').count(), 0);
  await phone.locator('.top-sheet button.primary').click();
  await desktop.locator('[data-do=revoke-0]').waitFor();
  assert.ok(calls.some((c) => c.op === 'send' && c.payload.content === '测试输入'));
  await click('revoke-0');
  await phone.getByText('刷新', { exact: true }).click();
  await phone.waitForURL('**/pair');
  await click('stop');
  await click('uu');
  await desktop.locator('.uu-setup-overlay').waitFor();
  assert.equal(await desktop.evaluate(() => window.__CLOWDER_UU_SETUP__.getState().step), 1);
  await desktop.evaluate(() => window.__CLOWDER_UU_SETUP__.close());
  await desktop.locator('[data-entry]').click();
  await click('wechat');
  await desktop.locator('.uu-setup-overlay').waitFor();
  assert.equal(await desktop.evaluate(() => window.__CLOWDER_UU_SETUP__.getState().step), 3);
  assert.deepEqual(errors, []);
  console.log('Chromium: chooser, Cloudflare/SSH setup, LAN pairing, chat, revoke, UU and WeChat passed');
} finally {
  await browser.close();
  await gateway.close();
  rmSync(dir, { recursive: true, force: true });
}
