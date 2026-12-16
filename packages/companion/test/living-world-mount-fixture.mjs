// Mount the real body (world.mjs + the director) and the real Host client over deterministic window/bridge inputs.
// No native window or media; nothing is drawn.
import { createBodyHostClient } from '../src/living-world/host-client.mjs';
import { mount } from '../src/living-world/world.mjs';
import { AREA, WORLD } from './living-world-fixture.mjs';

export const flush = () => new Promise(resolve => setImmediate(resolve));

/** Mounts the body. reads: the Host's answers to scene.get in order (a function: a later answer you resolve). holdAtlases:
 * the atlases do not load until loadAtlases() (a slow machine decoding them after the scene read is back). */
export async function body(reads, { waitForRead = true, sceneFields = ['box'], holdAtlases = false } = {}) {
  let t = 1000;
  const frames = new Map();
  let nextFrame = 0;
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const held = [];
  class Image { /** @param {string} _url */ set src(_url) { if (holdAtlases) held.push(this); else queueMicrotask(() => this.onload()); } }   // every atlas loads (it is never drawn)
  const loadAtlases = () => { for (const image of held.splice(0)) image.onload(); };
  const view = {
    document: doc, performance: { now: () => t }, Image,
    devicePixelRatio: 1, innerWidth: AREA[0], innerHeight: AREA[1], console,
    requestAnimationFrame: callback => { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const canvas = Object.assign(new EventTarget(), { style: {}, getContext: () => null, setPointerCapture() {} });
  const sent = [];
  const listeners = new Set();
  const queue = [...reads];
  let refuse = false;
  const bridge = {
    async request(command) {
      sent.push(structuredClone(command));
      if (command.kind === 'scene.get') { const next = queue.shift(); return typeof next === 'function' ? next() : next; }
      return command.kind === 'scene.report' && refuse ? { kind: 'error', code: 'session_required' } : { kind: 'ok' };
    },
    subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback); },
  };
  let retryCallback;
  const timers = { setTimeout: cb => { retryCallback = cb; return 1; }, clearTimeout() { retryCallback = undefined; }, setInterval: () => 0, clearInterval() {} };
  const client = createBodyHostClient({ bridge, timers, visibility: { hidden: () => doc.visibilityState === 'hidden', subscribe: cb => { doc.addEventListener('visibilitychange', cb); return () => doc.removeEventListener('visibilitychange', cb); } } });
  const seam = {};   // the world the page hands its host client (world.mjs host.start)
  const host = Object.assign(Object.create(client), { start: attached => { seam.world = attached; return client.start(attached); } });
  const emit = event => { for (const callback of listeners) callback(event); };
  const { engine, started } = mount(canvas, host, { data: WORLD, atlasUrls: WORLD.atlases, window: view });
  emit({ kind: 'body-area', width: AREA[0], height: AREA[1], ...(sceneFields ? { sceneFields } : {}) });   // a Host that stores the box
  if (waitForRead && !holdAtlases) await started;
  await flush();
  const step = (n = 1) => { for (let i = 0; i < n; i++) { t += 16; const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(t); } };
  step(3);
  const pointer = (type, x, y, pointerId = 1) => canvas.dispatchEvent(Object.assign(new Event(type), { button: 0, pointerId, clientX: x, clientY: y }));
  const visibility = state => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); };
  const reports = () => sent.filter(command => command.kind === 'scene.report');
  const retry = () => { const cb = retryCallback; retryCallback = undefined; cb?.(); };
  return { engine, brain: engine.brain, started, host: client, seam, sent, step, emit, pointer, visibility, reports, retry, loadAtlases, refuse: value => { refuse = value; } };
}

/** The box's grip centre (window px). */
export function grip(b) {
  const g = b.engine.boxGrip();
  return g ? [g.x + g.width / 2, g.y + g.height * 0.6] : null;
}
