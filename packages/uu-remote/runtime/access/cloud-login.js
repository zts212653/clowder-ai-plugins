// Adapted from the isolated login in mindfn/Hostlet-plugins remote-access/index.ts (MIT).
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { certificate, certDir } from './cloudflare-zone.js';
import { startChild } from './platform.js';

// The CLI opens its own authorization page. No URL containing login state,
// certificate, stdout or stderr crosses the panel boundary.
export function cloudLogin(dir, launch = startChild) {
  let active;
  let state = 'idle';
  async function cancel() {
    const task = active;
    if (!task) return;
    task.cancelled = true;
    await task.child.stop();
    await task.finished;
  }
  function start() {
    if (active) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(dir, 'login-'));
    let child;
    try {
      child = launch('cloudflared', ['tunnel', 'login'], { cwd: staging, home: staging });
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    state = 'waiting';
    const task = (active = { child, cancelled: false });
    const timer = setTimeout(() => child.kill(), 300000);
    timer.unref();
    task.finished = child.exited
      .then(({ code }) => {
        if (task.cancelled) {
          state = 'idle';
          return;
        }
        if (code !== 0) {
          state = 'failed';
          return;
        }
        const file = join(staging, '.cloudflared', 'cert.pem');
        const account = certificate(file);
        if (!account) {
          state = 'failed';
          return;
        }
        mkdirSync(certDir(dir), { recursive: true, mode: 0o700 });
        chmodSync(file, 0o600);
        renameSync(file, join(certDir(dir), account.zoneID.toLowerCase() + '.pem'));
        state = 'ready';
      })
      .catch(() => {
        state = 'failed';
      })
      .finally(() => {
        clearTimeout(timer);
        active = undefined;
        try {
          rmSync(staging, { recursive: true, force: true });
        } catch {
          state = 'failed';
        }
      });
  }
  return { start, cancel, status: () => state };
}
