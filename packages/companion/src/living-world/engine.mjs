// F336 Phase C, 小导演 (12-15): the director brain (brain.mjs) as the living body's engine. It speaks the seam of the 11-16
// card engine it replaced (retired with it), so world.mjs mounts it and host-client.mjs carries its scene unchanged:
// layout, tick, draw, renderKey, hitRects, anchorRect, menuHit, the pointer, snapshot / restoreScene / resetScene,
// setBehaviorEnabled, setSceneFields and a scene watch of its own (createDirectorWatch).
// The canvas is the transparent body window over the work area. He stands STAND_PX tall unless the Host names a height
// (body-area standHeight, from the ballSize setting), and never so tall that his largest frame takes more than
// HIT_SHARE_BUDGET of the work area: the Host refuses a click region over 15% of it, whole.
// The scene keeps the card's field shapes (pose {hub, facing, x}, ball, paper, hat, activity, lastSolo, box {x}), so a
// scene saved by the card restores here and the other way round; what he did not have (a ball, a sheet) is null.
import { createDirectorBrain } from './brain.mjs';

export const DEFAULT_STAND_PX = 150;
export const HIT_SHARE_BUDGET = 0.14;
export const SCHEMA_VERSION = 1;
export const GIFTS = Object.freeze(['ball', 'draft', 'box', 'plane']);
const GRIP_MIN = 12;   // window px: the thinnest band of the box still easy to take
const FACING = Object.freeze({ left: -1, right: 1 });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isShare = value => Number.isFinite(value) && value >= 0 && value <= 1;

export function createDirectorEngine({ data, now = () => performance.now(), standPx = DEFAULT_STAND_PX, seed, hitContext = null, reducedMotion } = {}) {
  const brain = createDirectorBrain({ data, now, hitContext, reducedMotion, seed: seed ?? ((Math.random() * 0x7fffffff) | 0) });
  const WD = data;
  // canvas px² of his largest frame: his size is capped so it fits the budget in any pose
  const largestHit = Math.max(...WD.frames.map(([, , w, h]) => (w / WD.scale) * (h / WD.scale)));
  const view = { W: 0, H: 0, dpr: 1, k: 0 };
  const e = { WD, brain, view, atlases: brain.atlases, behaviorEnabled: true, saveBox: false, sceneKept: () => false };
  brain.setCanMoveBox(() => e.saveBox && e.sceneKept());

  function layout(width, height, nextStandPx = standPx) {
    if (!(width >= 20 && height >= 20)) return false;
    if (Number.isFinite(nextStandPx) && nextStandPx > 0) standPx = nextStandPx;
    const H0 = WD.standH, cap = H0 * Math.sqrt(HIT_SHARE_BUDGET * width * height / largestHit);
    const size = Math.min(standPx, cap);
    view.W = width; view.H = height;
    brain.resize(width, height, size, view.dpr);
    view.k = brain.V.k;
    // a box in the hand with no room left for its grip: let go where it stands, a drop like any other (the card's #274 rule)
    if (brain.boxHeld() && e.saveBox && e.sceneKept() && !boxGrip() && brain.releaseBox()) e.boxDrops = (e.boxDrops || 0) + 1;
    return true;
  }
  let prev = 0;
  /** One animation tick at engine time ts (ms). */
  function tick(ts) {
    if (!view.W) return;
    const dt = prev ? Math.min(100, Math.max(0, ts - prev)) : 16; prev = ts;
    brain.advance(dt);
  }
  function draw(ctx) { brain.render(ctx); }
  function renderKey() { return brain.renderKey(); }

  function windowRect(r) {
    if (!r) return null;
    const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(view.W, Math.ceil(r.x + r.w)), y1 = Math.min(view.H, Math.ceil(r.y + r.h));
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : null;
  }
  const catWindowRect = () => (brain.ready() ? windowRect(brain.catRect()) : null);
  /** The box's grip, in window px, or null while it may not move (he is on it, or its new place would not be kept): the
   * whole box when it fits the room his largest frame leaves in the budget, else a band along its top, at least GRIP_MIN. */
  function boxGrip() {
    const b = brain.boxGeom(); if (!b || !brain.ready() || !(e.saveBox && e.sceneKept())) return null;
    const b2 = ballWindowRect(), spare = HIT_SHARE_BUDGET * view.W * view.H - largestHit * view.k * view.k - (b2 ? b2.width * b2.height : 0);
    const lid = 0.07 * brain.S.size, whole = windowRect({ x: b.x0, y: b.top - lid, w: b.w, h: b.h + lid });
    if (!whole || !brain.boxHit(b.x0 + b.w / 2, b.top)) return null;
    if (whole.width * whole.height <= spare) return whole;
    whole.height = Math.min(whole.height, Math.floor(spare / whole.width));
    return whole.height >= GRIP_MIN ? whole : null;
  }
  /** His paper ball, to take and throw (Landy 12-15): a little more than its size. */
  function ballWindowRect() { return brain.ready() ? windowRect(brain.ballRect()) : null; }
  /** Where a press is his: his frame's box (the press itself is tested on his drawn pixels), the box's grip and his ball. */
  function hitRects() { return [catWindowRect(), boxGrip(), ballWindowRect()].filter(Boolean); }
  function anchorRect() { return catWindowRect(); }
  function menuHit(x, y) { return brain.ready() && brain.catHit(x, y); }

  function pointerMove(x, y) { brain.pointerMove(x, y); }
  function pointerDown(x, y) { return brain.pointerDown(x, y); }
  /** 'click' when a short press on him ended (world.mjs opens the companion menu); a box let go is a scene moment. */
  function pointerUp() {
    const what = brain.pointerUp();
    if (what === 'box') e.boxDrops = (e.boxDrops || 0) + 1;
    return what;
  }
  function pointerCancel() { brain.pointerCancel(); }

  function snapshot() {
    const sc = brain.sceneState();
    return {
      schemaVersion: SCHEMA_VERSION,
      pose: { hub: sc.hub, facing: sc.facing < 0 ? 'left' : 'right', x: sc.x },
      ball: sc.ball ? { x: sc.ball.x, h: sc.ball.h, ceil: sc.ball.ceil } : null,
      paper: sc.paper ? { x: sc.paper.x, side: sc.paper.side, key: sc.paper.key } : null,
      hat: { askew: sc.hat === true },
      activity: sc.activity ? { kind: sc.activity.kind, frame: sc.activity.frame } : { kind: null, frame: 0 },   // not whether he is at it now
      lastSolo: sc.lastSolo || null,
      ...(e.saveBox && sc.box ? { box: { x: sc.box.x } } : {}),
    };
  }
  /** A kept scene (this engine's or the card's): where he sat and in which pose, his sheet, ball and box, and what he left
   * unfinished (the beret askew, a draft or a groom: kept until he takes it up again). A foreign snapshot is not a
   * successful read and leaves the current scene alone. */
  function restoreScene(snap) {
    if (!plain(snap) || snap.schemaVersion !== SCHEMA_VERSION) return false;
    const field = name => (plain(snap[name]) ? snap[name] : null);
    const pose = field('pose') || {}, paper = field('paper'), ball = field('ball'), box = field('box'), hat = field('hat'), activity = field('activity');
    brain.restoreScene({
      x: isShare(pose.x) ? pose.x : undefined, facing: FACING[pose.facing] || 1, hub: pose.hub,
      // the card kept only the sheet's centre (side 0 here): the brain lays it on his side it is on, as the card did
      paper: paper && isShare(paper.x) ? { x: paper.x, side: paper.side === -1 || paper.side === 1 ? paper.side : 0, key: typeof paper.key === 'string' ? paper.key : 'here' } : null,
      ball: ball && isShare(ball.x) ? { x: ball.x, h: isShare(ball.h) ? ball.h : 0, ceil: ball.ceil === true } : null,
      box: box && isShare(box.x) ? { x: box.x } : null,
      hat: !!hat && hat.askew === true, activity, lastSolo: snap.lastSolo,
    });
    return true;
  }
  function resetScene() { brain.resetScene(); }

  /** Off: he starts nothing by himself; what is under way plays out, and he still answers you and what you give him. */
  function setBehaviorEnabled(enabled) { e.behaviorEnabled = enabled; brain.setBehavior(enabled); }
  /** The scene fields the Host stores (host-client.mjs): the box's place is saved and movable only once it names box. */
  function setSceneFields(fields) { e.saveBox = fields.includes('box'); if (!e.saveBox) brain.pointerCancel(); }
  /** A gift from the companion menu (逗宪宪): 'ball', 'draft' or 'box'. False when he cannot take it now. */
  function give(kind) {
    if (kind === 'ball') return brain.giveBall();
    if (kind === 'draft') return brain.giveDraft();
    if (kind === 'box') return brain.giveBox();
    if (kind === 'plane') return brain.givePlane();
    return false;
  }
  /** What he is doing, for window.__xxCat and the browser checks: ready once every atlas is in and he has started. */
  function debug() {
    return { ...brain.info(), ready: brain.ready() && brain.atlases.every(Boolean), room: [view.W, view.H], behavior: e.behaviorEnabled,
      box: brain.T.box ? { x: Math.round(brain.T.box.x), held: brain.boxHeld() } : null, saved: e.saveBox, stand: Math.round(brain.S.size) };
  }

  return Object.assign(e, {
    layout, tick, draw, renderKey, hitRects, anchorRect, menuHit, boxGrip,
    pointerMove, pointerDown, pointerUp, pointerCancel,
    snapshot, restoreScene, resetScene, setBehaviorEnabled, setSceneFields, give, debug,
  });
}

/** Calls onMoment once per semantic moment: he settles somewhere new or in a new pose, his sheet or ball comes to rest
 * somewhere new, the box is let go. Moving between them reports nothing (the last settled moment stands). reset() takes
 * the scene as seen (after a restore): a restored scene starts him on his next step, so the scene as he first stands in
 * it is the baseline, not a moment. */
export function createDirectorWatch(engine, onMoment) {
  let seen;
  let settledAt = null;
  let primed = false;
  function read() {
    const sc = engine.brain.sceneState(), info = engine.brain.info();
    if (info.settled) settledAt = [sc.hub, Math.round(sc.x * 100)];
    const B = info.ball, ball = sc.ball && B && !(B.v || B.air || B.held) ? [Math.round(sc.ball.x * 100), B.ceil] : 'moving';
    // what he left unfinished is a moment too (the card's watch, Terra #339): the beret, an activity started, put off or
    // done (not its frame), the last solo
    const act = sc.activity ? `${sc.activity.active ? 'doing' : 'left'}:${sc.activity.kind}` : null;
    return JSON.stringify([settledAt, sc.paper ? Math.round(sc.paper.x * 100) : null, sc.ball ? ball : null, sc.box ? Math.round(sc.box.x * 100) : null, engine.boxDrops || 0, sc.hat, act, sc.lastSolo]);
  }
  return {
    reset() { settledAt = null; seen = read(); primed = engine.brain.ready(); },
    check() {
      const now = read();
      if (!primed) { seen = now; primed = engine.brain.ready(); return false; }
      const changed = seen !== undefined && now !== seen;
      seen = now;
      if (changed) onMoment();
      return changed;
    },
  };
}
