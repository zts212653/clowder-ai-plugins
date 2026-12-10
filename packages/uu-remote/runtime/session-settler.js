/**
 * Runtime fallback that brings the Clowder window forward when a UU session
 * starts. The console settle only runs while the plugin console is mounted;
 * this watcher keeps the notification-click path reliable with that page closed.
 */

const DEFAULT_INTERVAL_MS = 3_000;
const DEFAULT_TITLE = 'Clowder AI';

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
  } = options;
  if (typeof displayProbe !== 'function' || typeof maximizeWindow !== 'function') {
    throw new Error('session settler needs displayProbe and maximizeWindow');
  }

  let timer = null;
  let busy = false;
  let previousActive = null;

  async function settle() {
    const maximized = await maximizeWindow({ title: titleHint }).catch((error) => ({
      supported: false,
      error: String(error?.message ?? error),
    }));
    const focused =
      typeof focusWindow === 'function'
        ? await focusWindow({ title: titleHint }).catch(() => null)
        : null;
    log('info', 'uu-remote session settle', {
      maximized: maximized?.maximized === true,
      foreground: focused?.foreground === true,
    });
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const probe = await displayProbe();
      const active =
        probe?.presence?.uuSessionActive === true ||
        (Array.isArray(probe?.displays) &&
          probe.displays.some(
            (display) => display?.attachedToDesktop === true && display?.isGameViewer === true,
          ));
      if (active && previousActive !== true) await settle();
      previousActive = active;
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
    previousActive = null;
    void tick();
    timer = setInterval(() => void tick(), Math.max(500, Number(intervalMs) || DEFAULT_INTERVAL_MS));
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    previousActive = null;
  }

  return { start, stop, tick };
}
