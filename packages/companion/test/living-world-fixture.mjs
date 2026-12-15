// The living body's engine (小导演, living-world/engine.mjs) for unit tests: the real world data and engine on a fake clock and a
// fixed seed, with every atlas present (nothing is drawn).
import { readFileSync } from 'node:fs';
import { createDirectorEngine } from '../src/living-world/engine.mjs';

export const WORLD = JSON.parse(readFileSync(new URL('../assets/skins/xianxian-director/world.json', import.meta.url), 'utf8'));
export const AREA = [1440, 860];

/** stand: the Host's standHeight (default 150). store: the scene fields the Host stores (box among them by default). */
export function world({ at = 1000, seed = 7, stand, store = ['box'], kept = true, reducedMotion } = {}) {
  let t = at;
  const engine = createDirectorEngine({ data: WORLD, now: () => t, seed, reducedMotion });
  engine.atlases.forEach((_, index) => { engine.atlases[index] = { index }; });
  engine.setSceneFields(store);
  engine.sceneKept = () => kept;
  engine.layout(...AREA, stand);
  const run = (ms, each = () => {}) => { for (const end = t + ms; t < end;) { t += 16; engine.tick(t); each(); } };
  return { engine, brain: engine.brain, run, now: () => t, advance: ms => { t += ms; } };
}

/** A saved scene as the Host would hand it back (the card's field shapes, which the director keeps). */
export function saved(overrides = {}) {
  return {
    schemaVersion: 1, pose: { hub: 'FS', facing: 'right', x: 0.5 }, ball: { x: 0.7, h: 0, ceil: false }, paper: { x: 0.3 },
    hat: { askew: false }, activity: { kind: null, frame: 0 }, lastSolo: null, ...overrides,
  };
}

/** Runs him until test(info) holds or ms pass; returns whether it held. */
export function until(w, ms, test) {
  for (const end = w.now() + ms; w.now() < end;) { w.run(16); if (test(w.brain.info())) return true; }
  return false;
}

/** The box's centre in window px (null without one). */
export const boxX = w => (w.brain.T.box ? w.brain.T.box.x : null);
/** A press point on the box's grip. */
export function gripPoint(w) {
  const g = w.engine.boxGrip();
  return g ? [g.x + g.width / 2, g.y + g.height * 0.6] : null;
}
