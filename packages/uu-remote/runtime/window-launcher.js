import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

const PORTRAIT_WIDTH = 430;
const PORTRAIT_HEIGHT = 932;

function assertSafeLoopbackRemoteUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/remote' || !parsed.port) {
    throw new Error('仅允许打开本机 127.0.0.1 的 /remote 竖屏地址');
  }
  return parsed.href;
}

async function firstExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const ok = await access(candidate, constants.X_OK)
      .then(() => true)
      .catch(() => false);
    if (ok) return candidate;
  }
  return null;
}

function windowsAppBrowserCandidates() {
  const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
  const local = process.env.LocalAppData ?? '';
  return [
    join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    local ? join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local ? join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ];
}

function detachSpawn(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      shell: false,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function openPortraitCompanionWindow(rawUrl, options = {}) {
  const safeUrl = assertSafeLoopbackRemoteUrl(rawUrl);
  if (typeof options.spawnWindow === 'function') {
    await options.spawnWindow({ url: safeUrl, width: PORTRAIT_WIDTH, height: PORTRAIT_HEIGHT });
    return {
      launched: true,
      mode: 'custom',
      url: safeUrl,
      message: `已弹出 ${PORTRAIT_WIDTH}×${PORTRAIT_HEIGHT} 独立竖屏伴侣窗：${safeUrl}`,
    };
  }

  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const browser = await firstExecutable(windowsAppBrowserCandidates());
    if (browser) {
      await detachSpawn(browser, [
        `--app=${safeUrl}`,
        `--window-size=${PORTRAIT_WIDTH},${PORTRAIT_HEIGHT}`,
        '--new-window',
      ]);
      return {
        launched: true,
        mode: 'app-window',
        url: safeUrl,
        message: `已弹出 ${PORTRAIT_WIDTH}×${PORTRAIT_HEIGHT} 无边框竖屏伴侣窗（${safeUrl}）。请在手机「网易 UU 远程」中切换至该窗口或虚拟竖屏。`,
      };
    }
    await detachSpawn('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl]);
    return {
      launched: true,
      mode: 'default-browser',
      url: safeUrl,
      message: `已在默认浏览器打开 ${safeUrl}（建议将该窗口拖窄为竖屏比例配合 UU 远程捕获）。`,
    };
  }

  if (platform === 'darwin') {
    await detachSpawn('open', [safeUrl]);
    return { launched: true, mode: 'default-browser', url: safeUrl, message: `已打开 ${safeUrl}` };
  }

  await detachSpawn('xdg-open', [safeUrl]);
  return { launched: true, mode: 'default-browser', url: safeUrl, message: `已打开 ${safeUrl}` };
}
