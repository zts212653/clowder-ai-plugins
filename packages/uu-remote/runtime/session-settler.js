/**
 * Runtime fallback that brings the Clowder window forward when a UU session
 * starts. The console settle only runs while the plugin console is mounted;
 * this watcher keeps the notification-click path reliable with that page closed.
 */

const DEFAULT_INTERVAL_MS = 3_000;
const DEFAULT_TITLE = 'Clowder AI';
const MAX_ATTEMPTS = 3;
const START_WINDOW_MS = 15_000;

/**
 * @param {{
 *   displayProbe: () => Promise<any>,
 *   maximizeWindow: (options: { title?: string }) => Promise<any>,
 *   focusWindow?: (options: { title?: string }) => Promise<any>,
 *   titleHint?: string,
 *   intervalMs?: number,
 *   log?: (level: string, message: string, detail?: object) => void,
 *   now?: () => number,
 * }} options
 */
export function createSessionSettler(options = {}) {
  const {
    displayProbe,
    maximizeWindow,
    focusWindow,
    titleHint = DEFAULT_TITLE,
    intervalMs = DEFAULT_INTERVAL_MS,
    log = () => {},
    now = Date.now,
  } = options;
  if (typeof displayProbe !== 'function' || typeof maximizeWindow !== 'function') {
    throw new Error('session settler needs displayProbe and maximizeWindow');
  }

  let timer = null;
  let busy = false;
  let session = null;
  let generation = 0;

  async function settle(epoch, attempt) {
    const maximized = await maximizeWindow({ title: titleHint }).catch((error) => ({
      supported: false,
      error: String(error?.message ?? error),
    }));
    if (epoch !== generation) return false;
    const focused =
      maximized?.foreground !== true && typeof focusWindow === 'function'
        ? await focusWindow({ title: titleHint }).catch(() => null)
        : null;
    const foreground = maximized?.foreground === true || focused?.foreground === true;
    log(foreground ? 'info' : 'warn', 'uu-remote session settle', {
      attempt,
      maximized: maximized?.maximized === true,
      foreground,
      reason: foreground ? undefined : focused?.reason ?? maximized?.reason ?? 'foreground_not_confirmed',
    });
    return foreground;
  }

  async function tick() {
    if (busy) return;
    busy = true;
    const epoch = generation;
    try {
      const probe = await displayProbe();
      if (epoch !== generation || !probe || probe.supported === false || probe.probeError) return;
      const display = probe.displays?.find((d) => d?.attachedToDesktop && d.isGameViewer);
      const mux = probe.uuRuntime?.muxProcessActive === true;
      if (!display && !mux && !probe.presence?.uuSessionActive) {
        session = null;
        return;
      }
      // A UU window may already be open before the phone connects. A new
      // stream or virtual monitor is stronger evidence than that early signal.
      const screen = display ? display.deviceName || 'virtual' : null;
      if (!session || (screen && screen !== session.screen) || (mux && !session.mux && !screen)) {
        session = { attempts: 0, deadline: 0, done: false };
      }
      session.screen = screen;
      session.mux = mux;
      if (session.done || probe.presence?.workstationLocked) return;
      if (!session.attempts) session.deadline = now() + START_WINDOW_MS;
      if (session.attempts >= MAX_ATTEMPTS || now() >= session.deadline) return;
      const current = session;
      current.done = await settle(epoch, ++current.attempts);
    } catch (error) {
      log('warn', 'uu-remote session settle failed', {
        error: String(error?.message ?? error),
      });
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    generation++;
    session = null;
    void tick();
    timer = setInterval(() => void tick(), Math.max(500, Number(intervalMs) || DEFAULT_INTERVAL_MS));
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    generation++;
    session = null;
  }

  return { start, stop, tick };
}
