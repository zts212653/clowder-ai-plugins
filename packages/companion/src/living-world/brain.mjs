// F336 Phase C, 小导演 (12-15): the living body's brain. This is the 12-06 page-stage director (page-stage-director.js;
// Landy 12-08 「挺可爱的」, and 「直接迁移成我们的猫猫球」) moved onto the desktop. His rules are the page's, kept as
// they were: hubs, whole idle loops, one-way transitions, walks fitted to the spot, jumps carried along a parabola, the
// wall and the bar, the draft, the hat, the ball and the lure, your pointer as the hand. What changed is the ground under
// him: no page components, only the work area. The floor is its bottom edge, the walls its left and right edges, the bar
// its top edge (the trip: up a wall, hand over hand along the top, the drop); and, once you have given him one, a box
// on the floor whose top is a line he jumps onto. A click on him is a call (engine.mjs opens the companion menu); the
// page's threads, approval card, name tag, probe and dev bar are gone.
// Time is the caller's: advance(dt) steps him by dt ms of engine time (world.mjs stops that clock while the window is
// hidden). Positions are window px: (fx, fy) is where his paws stand; k = window px per canvas px (STAND_H canvas px =
// his standing height, S.size window px).
export function createDirectorBrain({ data: WD, now = () => performance.now(), seed = 7, hitContext = null, reducedMotion = () => false }) {
const sum = (a, i0 = 0, i1) => (a || []).slice(i0, i1).reduce((p, v) => p + v, 0);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const REFX = WD.refx, GROUND = WD.ground, STAND_H = WD.standH;
// each outfit fills its own 480 canvas; heightRatio (signed lineup, 小导演 = 1) sets how tall he is next to the others
const HR = WD.heightRatio || 1, kOf = size => size * HR / STAND_H;
const C = WD.clips;
const WS = C['walk-start'], WK = C.walk, WP = C['walk-stop'];
const WALK_ENTER = WK.enterFromStart, WALK_STOP_FROM = WK.stopFrom, WALKCLIPS = new Set(['walk-start', 'walk', 'walk-stop']);
// one walk, standing to standing (canvas px): start + entry into the cycle + n whole cycles + the stop + onto the ST hub
const L_START = WS.entryFrom['hub-ST'][0] + sum(WS.dx, 1), L_ENTER = WK.entryFrom['walk-start'][0], L_CYCLE = sum(WK.dx);
const L_PART = (() => { let d = 0; for (let i = WALK_ENTER; i !== WALK_STOP_FROM; ) { i = (i + 1) % WK.dx.length; d += WK.dx[i]; } return d; })();
const L_STOP = WP.entryFrom.walk[0] + sum(WP.dx, 1), L_HUB = WP.exitDx || 0;
const walkLen = c => L_START + L_ENTER + L_PART + c * L_CYCLE + L_STOP + L_HUB;
WS.entryAny = WS.entryFrom['hub-ST'];   // every clip that ends standing ends on the ST hub frame
const IDLES = {}; for (const [n, c] of Object.entries(C)) if (c.kind === 'idle') (IDLES[c.hub] = IDLES[c.hub] || []).push(n);
// standing up / down: four cats share this file and only an outfit whose pack has the M171 set uses it (守望猫 12-02);
// build_director.py packs all four of those clips or none
const WSET = !!C['ws-turn'], UP = WSET ? 'ss-to-ws' : 'ss-to-st', DOWN = WSET ? 'ws-to-ss' : 'st-to-ss';
// jumps: a pack with both in-place jumps (奶盖 12-05) changes line by jumping; without them, the fade placeholder
const JUMP = !!(C['jump-up'] && C['jump-down'] && C['jump-up'].landing && C['jump-down'].landing);
const FADE_MS = 200, START_FLOOR = 80, CHAIN = 2.2;   // CHAIN: the settle and wind-up between chained jumps run this much faster   // ms: the shortest a walk-start frame is held (M171 set)
// the wall and the bar (batch 3, 小导演 12-05): packs with the climb set go up and down the sidebar's right edge, hang from
// the top line and go hand over hand along it (Landy 12-05: 「沿着那个边框往上爬…握着像杠杆那个样子游荡过去」)
const CLIMB = !!(WSET && JUMP && C['ws-to-climb'] && C['climb-to-hang'] && C['hang-drop'] && C.climb && C.shimmy);
// head first down the wall (小导演 12-06): packs with ws-to-climb-down, the climb-down loop and climb-down-to-ws. Going down
// the wall from a line he tips over its edge head first onto the wall below it, climbs down head first, and steps off onto
// the line below; the up loop played backwards is kept only for turning round mid-climb (he was going up)
const HEADDOWN = !!(CLIMB && C['ws-to-climb-down'] && C['climb-down'] && C['climb-down-to-ws'] && C['climb-down-to-ws'].lift);
// a change of line along the sidebar this many of his heights or more is climbed, not jumped (2 jumps cover up to 5)
const CLIMB_DY = 3.5;
// the loops' mean ms a frame, each frame held in proportion to its step (the walk's rule). The climb manifest suggests
// 160, but the page's wall is 12 of his heights: 23 s from the floor to the top at 160, 14.5 s at 100 (hydrogen 12-05:
// too long to watch, a treadmill; aim 5-7 s), so the climb ran at 65 with the 102 px stride. 奶盖's v3 loop (12-05 22:43)
// climbs 177 px a cycle; at 80 a frame he goes floor to top in about 6.7 s with fewer, longer strides. The get-off (the
// mount backwards) is quicker than the mount (at 2.5x it read slightly awkward, leaning back toward the wall)
const CLIMB_MS = 80, SHIMMY_MS = 165, OFF_SPEED = 1.4;
// the head-first loop: the same mean pace as the climb up (each frame held in proportion to its step, 177 px a cycle)
const CLIMB_DOWN_MS = 80;
// idle: about one relocation in TRIP_EVERY goes up the wall, along the bar and drops back down; the drop falls at
// DROP_G of his heights per s² (a real cat: 9.8 m/s² over ~0.3 m), leaving the bar with DROP_V0 of the fall's mean speed
// already (from rest it hung there half a second and then popped several rows down: hydrogen 12-05), and the hanging
// frames before the release play DROP_PRE times quicker than the clip's speed
// DROP_PRE: the frames before he lets go, 1.0 since 12-05 22:50 (at 1.5 they flashed by in 0.25 s and hydrogen saw him
// snap from the bar into the fall with no letting go). C2H_HOLD: climb-to-hang v2 (奶盖 12-05) sits near its half-turn
// pose from frame 2 to 29 (each frame 74-82 off frame 0, jittering) and turns after; that stretch runs C2H_HOLD_X faster
// (hydrogen: about 1 s frozen at the top before the turn)
// TRIP_EVERY: 3 on the page; on the desktop, beside your work, one relocation in 4 (Landy tries it; tune by his word)
const TRIP_EVERY = 4, DROP_G = 30, DROP_V0 = 0.25, DROP_PRE = 1.0, C2H_HOLD = [2, 29], C2H_HOLD_X = 1.75;
// the research draft (batch 6, 小导演 12-05; the old demo's 研究草稿, Landy's pick): packs with fs-draft and its prop
const DRAFT = !!(C['fs-draft'] && C['fs-draft'].pawX && WD.props && WD.props['draft-paper']);

// ---------------------------------------------------------------- seeded randomness
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
let rnd = mulberry32(seed);
const rr = (a, b) => a + (b - a) * rnd();
// the draft's own stream: whether a stint drafts and for how long he studies, so everything else plays as before
let drnd = mulberry32(seed + 0x9e37);

// ---------------------------------------------------------------- atlases (the mount fills them in as they load)
const atlases = WD.atlases.map(() => null);
const ready = () => atlases.every(Boolean);

// ---------------------------------------------------------------- stage state
const S = {
  size: 150, paused: false, simT: 0, goal: { kind: 'idle' }, goalVer: 1, idle: null, behavior: true,
  ptr: { x: -1, y: -1, at: -1e9, restSince: 0, hist: [], down: null, stillNear: 0, stroke: { ax: [0, 0], ay: [0, 0], turns: [], last: 0, on: false } },
  exitLog: [], fades: [], jumps: [], walks: [], climbs: [], drops: [], drafts: [], extras: [], plays: [], rolls: [], pounces: [], catches: [], throws: [], fetches: [], idleLoops: 0,
  // what a kept scene left unfinished (restoreScene): the beret askew till he starts putting it right (hatKept), a draft or a
  // groom till he takes it up again (resume: { kind, frame } as kept); lastSolo, the last of his own things he did
  hatKept: false, resume: null, lastSolo: null,
};
const reduced = () => reducedMotion();
const V = { W: 0, H: 0, dpr: 1, k: kOf(S.size) };
let ctx = null;   // the context render() draws on, for the draw helpers

// ---------------------------------------------------------------- terrain: the work area, and his box when there is one
// A segment is a line his paws can stand on: { id, y, x0, x1 } (x0..x1 = where his anchor may be). floorL: the work
// area's bottom edge less FLOOR_PAD (his shadow and the props' near edges stay on screen). top: its top edge, the bar he
// hangs from, never stood on (blocked). box: the top of the box (BOX_W x BOX_H of his standing height) once it is out.
const T = { map: new Map(), list: [], box: null };   // T.box: { x: its centre, window px } or null
const FLOOR_PAD = 6, CEIL_PAD = 1, BOX_W = 1.25, BOX_H = 0.45, BOX_EDGE = 0.3;
const boxGeom = () => { if (!T.box) return null; const w = BOX_W * S.size, h = BOX_H * S.size, y = V.H - FLOOR_PAD; return { x0: T.box.x - w / 2, x1: T.box.x + w / 2, w, h, bottom: y, top: y - h }; };
function measure() {
  const size = S.size, m = Math.round(0.42 * size), W = V.W, segs = [];
  segs.push({ id: 'top', y: CEIL_PAD, x0: m, x1: W - m, blocked: true });
  segs.push({ id: 'floorL', y: V.H - FLOOR_PAD, x0: m, x1: W - m });
  const b = boxGeom();
  if (b) { const e = Math.min(BOX_EDGE * size, b.w / 2 - 1); segs.push({ id: 'box', y: b.top, x0: b.x0 + e, x1: b.x1 - e }); }
  T.list = segs; T.map = new Map(segs.map(s => [s.id, s]));
}
const seg = id => T.map.get(id);



// ---------------------------------------------------------------- path planning over the edges
// Moving along a line = the upright walk. Changing line = a jump, which this cast has no art for yet: he walks to the
// take-off point (right under/over the landing point when that is on his line), fades out, fades in standing there.
// One fade per change of line (a placeholder is not worth splitting into steps); Dijkstra over segments, fewest fades.
const TOL = () => Math.max(6, 0.14 * S.size);
const minWalkPx = () => 0.55 * walkLen(0) * V.k;   // closer than about half the shortest walk: do not stand up to walk it
const tolFor = id => (id === 'floorL' ? Math.max(TOL(), minWalkPx()) : TOL());
// with jump art (JUMP) one jump is at most HOP_CAP of his heights, so a long way up or down goes row by row like stairs
// (the default cast's rule); the fade placeholder has no cap, one fade per change of line as before
const HOP_CAP = 2.5;
function hopBetween(A, xa, B, want, cap = Infinity) {
  const size = S.size;
  if (Math.abs(A.y - B.y) < 4 || Math.abs(A.y - B.y) > cap * size * HR) return null;
  const land = clamp(want != null ? want : xa, B.x0, B.x1);
  const onA = xa >= A.x0 - 0.2 * size && xa <= A.x1 + 0.2 * size;
  let x0 = clamp(land, A.x0, A.x1);
  if (onA && Math.abs(x0 - xa) < minWalkPx()) x0 = clamp(xa, A.x0, A.x1);
  else if (onA) {   // a walk to the take-off point: a whole walk (start + n cycles + stop, nothing stretched); the fade
    const dir = Math.sign(x0 - xa); let best = null;   // takes up what is left over sideways
    for (let c = 0; c < 30; c++) { const x = xa + dir * walkLen(c) * V.k; if (x < A.x0 - 1 || x > A.x1 + 1) break; if (!best || Math.abs(x - land) < Math.abs(best - land)) best = x; }
    if (best != null && Math.abs(best - land) <= 0.8 * size) x0 = best;
  }
  if (Math.abs(land - x0) > 2.6 * size) {   // too far sideways to be a jump: onto the line just off the side he leaves
    if (want == null) return null;           // from (the desktop's box: down for a ball by the far edge), then walk
    const near = clamp(x0 + Math.sign(land - x0) * 1.2 * size, B.x0, B.x1);
    if (Math.abs(near - x0) > 2.6 * size) return null;
    return { x0, x1: near };
  }
  return { x0, x1: land };
}
function plan(fromId, fromX, tgt) {
  if (CLIMB && S.goal.kind === 'idle' && S.idle && S.idle.trip && !S.idle.trip.done) { const t = planTrip(); if (t) return t; }
  const c = CLIMB && planClimb(fromId, fromX, tgt); if (c) return c;
  if (!JUMP) return planWith(fromId, fromX, tgt, Infinity);
  return planWith(fromId, fromX, tgt, HOP_CAP) || planWith(fromId, fromX, tgt, 6);   // no ledges in between: allow a big jump rather than stay stuck
}
// ---- the wall (the sidebar's right border) and the bar (the top line). The art is drawn in place on its own canvas:
// climbing, his paws are on canvas x wallX (the climb set's wall is on his right); hanging, on canvas y barY. So on the
// wall his anchor is that far from the page's wall line, and hanging it is that far below the top line.
// the desktop has two walls: side 1 = the wall on his right (the work area's right edge), side -1 = on his left (its left edge)
const wallLineX = side => (side > 0 ? V.W - 0.5 : 0.5);
const wallFx = side => wallLineX(side) - side * (C['ws-to-climb'].wallX - REFX) * V.k;
// hanging, the top line (the header's 1 px border, its middle half a px above the segment) crosses his paws BAR_GRIP
// canvas px below their tops: with the paw tops just under it he looked detached, touching it from below (hydrogen 12-05)
const BAR_GRIP = 10;
const hangFy = () => seg('top').y - 0.5 + (GROUND - C['climb-to-hang'].barY - BAR_GRIP) * V.k;
const liftPx = () => C['ws-to-climb'].lift * V.k;
const climbCycPx = () => -sum(C.climb.dy) * V.k;   // how far up one climb cycle takes him (page px)
const downCycPx = () => (HEADDOWN ? sum(C['climb-down'].dy) * V.k : climbCycPx());   // how far down one head-first cycle takes him
const offDownPx = () => C['climb-down-to-ws'].lift[0] * V.k;   // above the line he steps down onto, when he lets go of the wall
const shimmyCycPx = () => Math.abs(sum(C.shimmy.dx)) * V.k;
// a line he can get on and off the wall from: below the bar, reaching the wall anchor on that side
function wallLine(s, side = 1) {
  if (!s || s.blocked || s.id === 'top' || !seg('top') || s.y <= seg('top').y + 4) return false;
  const x = wallFx(side), tol = tolFor(s.id); return x >= s.x0 - tol && x <= s.x1 + tol;
}
// a long way up or down the sidebar: to the wall, up (or down) it, off at the line, then along it to the spot
function planClimb(fromId, fromX, tgt) {
  const A = seg(fromId), B = tgt && seg(tgt.seg);
  if (!wallLine(A) || !wallLine(B) || Math.abs(A.y - B.y) < CLIMB_DY * S.size * HR) return null;
  const x = wallFx(1), steps = [];
  if (Math.abs(x - fromX) >= minWalkPx()) steps.push({ type: 'walk', seg: fromId, x });
  steps.push({ type: 'climb', from: fromId, to: B.id, x, side: 1, down: HEADDOWN && B.y > A.y });
  if (Math.abs(tgt.x - x) > tolFor(B.id)) steps.push({ type: 'walk', seg: B.id, x: tgt.x, final: true });
  return steps;
}
// the idle trip: to the wall on the side he is on, up to the bar, along it, and down onto the floor (its spot is where he lands)
function planTrip() {
  const tr = S.idle.trip, A = seg(cat.seg);
  if (!wallLine(A, tr.side)) { S.idle.trip = null; return null; }
  const x = wallFx(tr.side), steps = [];
  if (Math.abs(x - cat.fx) >= minWalkPx()) steps.push({ type: 'walk', seg: cat.seg, x });
  steps.push({ type: 'climb', from: cat.seg, to: 'bar', x, side: tr.side, trip: tr });
  return steps;
}
// a trip from where he is now: the side of the wall he is on; along the bar away from the wall, 2-5 cycles, as far as
// the floor reaches
function makeTrip(side) {
  const fl = seg('floorL'); if (!CLIMB || !fl || !seg('top')) return null;
  side = side || (cat.fx > V.W / 2 ? 1 : -1);   // the nearer wall
  const hx = wallFx(side), cyc = shimmyCycPx(), room = side > 0 ? hx - (fl.x0 + 0.3 * S.size) : (fl.x1 - 0.3 * S.size) - hx;
  const max = Math.min(5, Math.floor(room / cyc)); if (max < 1) return side > 0 ? null : makeTrip(1);
  const n = Math.min(max, 2 + Math.floor(rnd() * 4));
  return { side, shimmy: n, dropX: hx - side * n * cyc, done: false };
}
function wallTripNow(side) {
  measure(); if (!CLIMB || !seg(cat.seg) || cat.wall) return null;
  if (S.goal.kind !== 'idle' || !S.idle) startIdle();
  const tr = makeTrip(side); if (!tr) return null; startTrip(tr); return { ...tr };
}
function startTrip(tr) {
  const fl = seg('floorL');
  S.idle = { ...(S.idle || {}), spot: { key: 'trip', seg: 'floorL', off: tr.dropX - fl.x0 }, trip: tr, arrived: false, relocateAt: Infinity, napped: false, since: S.simT };
  setGoal({ kind: 'idle' });
}
function planWith(fromId, fromX, tgt, cap) {
  const A0 = seg(fromId); if (!A0 || !tgt) return null;
  const size = S.size, segs = T.list.filter(s => !s.blocked || s.id === fromId);
  const dist = new Map([[fromId, 0]]), pos = new Map([[fromId, fromX]]), prev = new Map(), done = new Set();
  for (;;) {
    let u = null, best = Infinity;
    for (const [id, d] of dist) if (!done.has(id) && d < best) { best = d; u = id; }
    if (u === null || u === tgt.seg) break;
    done.add(u);
    const A = seg(u), xa = pos.get(u);
    for (const B of segs) {
      if (B.id === u || done.has(B.id)) continue;
      const h = hopBetween(A, xa, B, B.id === tgt.seg ? tgt.x : null, cap); if (!h) continue;
      const c = best + Math.abs(h.x0 - xa) + size * 3 + (B.id === tgt.seg ? 0 : Math.abs(h.x1 - tgt.x) * 0.02);
      if (c < (dist.has(B.id) ? dist.get(B.id) : Infinity)) { dist.set(B.id, c); pos.set(B.id, h.x1); prev.set(B.id, { from: u, h }); }
    }
  }
  if (!dist.has(tgt.seg)) return null;
  const hops = []; let id = tgt.seg;
  while (id !== fromId) { const p = prev.get(id); hops.unshift({ from: p.from, to: id, x0: p.h.x0, x1: p.h.x1 }); id = p.from; }
  const steps = []; let x = fromX;
  for (const h of hops) {
    if (Math.abs(h.x0 - x) > 2) steps.push({ type: 'walk', seg: h.from, x: h.x0 });
    steps.push({ type: 'hop', from: h.from, to: h.to, x0: h.x0, x1: h.x1 }); x = h.x1;
  }
  if (Math.abs(tgt.x - x) > tolFor(tgt.seg)) steps.push({ type: 'walk', seg: tgt.seg, x: tgt.x, final: true });
  return steps;
}

// ---------------------------------------------------------------- the cat
// what he is doing now; the transient parts (hop, react, play, pounce ...) come and go as he does them
/** @type {Record<string, any>} */
const cat = {
  clip: 'hub-FS', i: 0, acc: 0, loops: 0, facing: 1, last: '', fix: null, fixAt: 0,
  seg: 'floorL', fx: 80, fy: 0, path: null, walk: null, fade: null, exitRun: null, goalVer: 0, holdMs: 800, alpha: 1, act: 'idle', happyUntil: 0,
  wall: null, rev: false, hop: null, bridge: null, react: null, wantReact: null, draft: null, xa: null, play: null, pounce: null, back: false,
};
const hearts = [];
const clip = () => C[cat.clip];
const curFrame = () => { const c = clip(); return c.frames[clamp(cat.i, 0, c.frames.length - 1)]; };
const hubOf = name => { const c = C[name]; return c.kind === 'hub' || c.kind === 'idle' ? c.hub : c.kind === 'transition' ? c.to : c.to === 'WALK' ? 'WALK' : 'ST'; };
function frameRect(f, fx, fy, facing, k) {
  const [, , w, h, ox, oy] = WD.frames[f], s = WD.scale;
  const x0 = facing > 0 ? fx + (ox - REFX) * k : fx - (ox + w / s - REFX) * k;
  return { x: x0, y: fy + (oy - GROUND) * k, w: w / s * k, h: h / s * k };
}
function catRect() { return frameRect(curFrame(), cat.fx, cat.fy, cat.facing, V.k); }
let started = false;
// a press counts as on the cat only where he is drawn (alpha), not anywhere in his frame's box: a taller cast (砚砚 x1.29)
// sitting at a row end has a box reaching into the row above, whose blank right end must still open that row (守望猫 12-02)
// hitContext: a 9 x 9 2d context (willReadFrequently) from the mount; without one (tests) his frame's box counts
const hitG = hitContext;
function catHit(px, py) {
  if (!ready() || !started || cat.alpha < 0.5) return false;
  const r = catRect(); if (px < r.x || px > r.x + r.w || py < r.y || py > r.y + r.h) return false;
  const f = curFrame(), [ax, ay, w, h, , , aid] = WD.frames[f], atlas = atlases[aid || 0]; if (!atlas || !hitG) return true;
  let u = (px - r.x) / r.w; if (cat.facing < 0) u = 1 - u;
  const cx = Math.round(ax + u * w), cy = Math.round(ay + (py - r.y) / r.h * h), R = Math.max(1, Math.round(3 * w / r.w));   // ~3 page px of slack
  const x0 = Math.max(ax, cx - R), y0 = Math.max(ay, cy - R), x1 = Math.min(ax + w, cx + R + 1), y1 = Math.min(ay + h, cy + R + 1);
  if (x1 <= x0 || y1 <= y0) return false;
  hitG.clearRect(0, 0, 9, 9); hitG.drawImage(atlas, x0, y0, x1 - x0, y1 - y0, 0, 0, 9, 9);
  const d = hitG.getImageData(0, 0, 9, 9).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 64) return true;
  return false;
}

// ---- playback
function play(name, at = 0) {
  if (name !== 'fs-draft') cat.draft = null;
  if (cat.xa && name !== cat.xa.name) cat.xa = null;
  cat.last = cat.clip; cat.clip = name; cat.i = at - 1; cat.fixAt = at; cat.loops = 0; cat.exitRun = null; cat.rev = false; cat.back = false;
  if (name !== 'ball-pounce') cat.pounce = null;
  if (name !== 'leap-catch') cat.leap = null;
  const nc = C[name], ef = (nc.entryFrom && nc.entryFrom[cat.last]) || nc.entryAny;
  cat.fix = ef ? [ef[0] - ((nc.dx || [])[at] || 0), 0] : null;
  if (nc.kind === 'hub') cat.holdMs = cat.holdNext || 0, cat.holdNext = 0;
  show();
}
function hold(hub, ms) { cat.holdNext = ms; play('hub-' + hub); }   // the hub frame between loops / while standing
function show() {
  if (cat.react && cat.clip === cat.react.name) return reactStep();
  if (cat.draft && cat.clip === 'fs-draft') return draftStep();
  if (cat.xa && cat.clip === cat.xa.name) return extraStep();
  if (cat.back) { if (cat.i <= 0) { cat.back = false; return decide(C[cat.clip].frm, cat.clip); } cat.i--; return; }   // a clip played backwards (standing up out of the crouch)
  const c = clip(); cat.i++;
  if (cat.i >= c.frames.length) {
    if (c.loop) { cat.i = 0; cat.loops++; }
    else return ended();
  }
  if (cat.hop && cat.clip === cat.hop.name) { jumpBeat(); if (rebound()) return; }
  if (cat.pounce && cat.clip === 'ball-pounce') return pounceBeat();
  if (cat.wall) return wallBeat();
  let dx = c.dx ? c.dx[cat.i] : 0;
  if (cat.fix && cat.i === (cat.fixAt || 0)) { dx += cat.fix[0]; cat.fix = null; }
  if (cat.walk && WALKCLIPS.has(cat.clip)) dx *= cat.walk.f;
  if (cat.seg) cat.fx += dx * V.k * cat.facing;
  if (cat.leap && cat.clip === 'leap-catch') leapBeat();
}
function ended() {
  const c = clip(), name = cat.clip;
  if (c.kind === 'idle' && cat.play) return decide(c.hub, name);   // the crouch's wiggle during a play: straight on
  if (c.kind === 'idle') { S.idleLoops++; return hold(c.hub, rr(450, 1300)); }   // a whole loop played: back on the hub a moment
  if (c.kind === 'hub') return decide(c.hub, name);
  if (name === 'walk-stop') { cat.fx += L_HUB * V.k * (cat.walk ? cat.walk.f : 1) * cat.facing; cat.walk = null; return decide('ST', name); }
  if (name === BRIDGE && cat.bridge) {   // off the bridge into the next jump's take-off crouch
    const nx = cat.bridge.nx; cat.bridge = null;
    if (cat.path && cat.path[0] === nx) return startJump(nx, C[jumpName(nx)].bridgeInto);
  }
  if (name === 'ws-turn') cat.facing = -cat.facing;
  if (cat.hop && name === cat.hop.name) cat.hop = null;   // landed and settled back on the stand   // turned round on the spot: the stand now faces the other way
  return decide(c.to, name);
}
// 逗他的时候 (a play: the ball, the plane, your hand's lure) he is quick about it: getting up, turning round, crouching and
// walking up to it at PLAY_X (Landy 12-15: 「太刻意、太端着……一板一眼」, every step a whole deliberate clip); the pounce,
// the pin and calming down afterwards keep their own pace
const PLAY_X = 1.6, PLAY_FAST = new Set(['fs-to-ws', 'ss-to-ws', 'loaf-to-ss', 'nap-to-ss', 'ws-turn', 'ws-to-crouch', 'walk-start', 'walk', 'walk-stop']);
// fetching his ball from up top is play too: to the wall, up it and along under the top edge
const FETCH_FAST = new Set([...PLAY_FAST, 'ws-to-climb', 'climb', 'climb-to-hang', 'shimmy']);
const fetching = () => !!((cat.wall && cat.wall.fetch === true) || (!cat.wall && S.idle && S.idle.trip && S.idle.trip.fetch && !S.idle.trip.done));
const playX = () => ((cat.play && !cat.play.end && !cat.back && PLAY_FAST.has(cat.clip)) || (fetching() && FETCH_FAST.has(cat.clip)) ? PLAY_X : 1);
function frameMs() { return clipFrameMs() / playX(); }
function clipFrameMs() {
  const c = clip();
  if (c.kind === 'hub') return Math.max(16, cat.holdMs);
  if (c.kind === 'idle') return 1000 / c.fps / (cat.exitRun ? exitX() : cat.play && cat.clip === 'crouch-wait' ? (cat.play.mode === 'lure' ? CROUCH_X : CROUCH_TOY_X) : 1);
  if (c.kind === 'cycle') return loopMs();
  if (c.kind === 'transition') {
    if (cat.draft && cat.clip === 'fs-draft') return draftMs();
    if (cat.xa && cat.clip === cat.xa.name) return extraMs();
    if (cat.clip === 'leap-catch' && cat.i > c.clapFrame && cat.i <= c.pinLandingFrame) return 1000 / c.fps / c.speed / LEAP_FALL_X;
    if (cat.clip === 'ball-pounce' && cat.i >= c.pinLandingFrame) return 1000 / c.fps / c.speed * (cat.goalVer !== S.goalVer ? 0.5 : PIN_SLOW);
    if (cat.clip === 'ball-pounce' && cat.i < c.takeoffFrame && cat.play && cat.play.mode === 'lure') return 1000 / c.fps / c.speed / WINDUP_X;
    // standing up out of the crouch (ws-to-crouch backwards): its last half barely moves (the crouch settling), which read
    // as 1.2 s frozen low before he rose (hydrogen 12-06): that half at STANDUP_X
    if (cat.back && cat.clip === 'ws-to-crouch') return 1000 / c.fps / c.speed / (cat.i > STANDUP_FROM ? STANDUP_X : 1);
    if (cat.clip === 'pounce-to-ss' && cat.goalVer !== S.goalVer) return 1000 / c.fps / c.speed * 0.6;
    // it got away and he goes after it once more: up off the pin at once, no settling (Landy 12-15 「太端着」)
    if (cat.clip === 'pounce-to-ss' && cat.play && cat.play.result === 'missed' && (cat.play.tries || 0) < 1) return 1000 / c.fps / c.speed * MISSED_UP;
    const D = cat.wall && cat.wall.drop;
    // in the air each frame gets its share of the fall (airW: by how much the drawn pose changes); before the release, quicker
    if (D && D.air && cat.clip === 'hang-drop' && cat.i >= c.release && cat.i < c.landing) return D.dur * (c.airW ? c.airW[cat.i - c.release] : 1 / (c.landing - c.release));
    if (D && cat.clip === 'hang-drop' && cat.i < c.release) return 1000 / c.fps / c.speed / DROP_PRE;
    if (cat.clip === 'climb-to-hang' && cat.i >= C2H_HOLD[0] && cat.i <= C2H_HOLD[1]) return 1000 / c.fps / c.speed / C2H_HOLD_X;
    const h = cat.hop, mine = h && cat.clip === h.name, air = mine && cat.i >= c.takeoff && cat.i < c.landing;
    const chained = mine && !air && ((h.phase === 'landed' && nextJump()) || (h.phase === 'pre' && h.chained));
    // a reaction: in and out quick (12-05 hydrogen: 1.5 s from the press to the lean read as no response), the hold gentle
    const R = cat.react, reacting = R && cat.clip === R.name, quick = reacting && (R.why === 'pet' || R.why === 'sniff') && R.phase !== 'hold';
    if (reacting && R.why === 'hat') return 1000 / c.fps / c.speed * hatPace(R);
    const rub = reacting && R.phase === 'hold' ? 1.35 : quick ? (R.phase === 'out' ? 0.45 : 0.5) : cat.rev ? 1 / OFF_SPEED : 1;
    return 1000 / c.fps / c.speed * (air ? h.as : chained ? 1 / CHAIN : 1) * rub;
  }
  // the start's first frame is the stand he is already on (the pack checks): no 200 ms standing still before the first step
  if (cat.clip === 'walk-start' && cat.i === 0 && c.firstIsHub) return 16;
  // M171 start (the relaxed set): its middle frames shift weight almost in place (小导演 dx 28/4 then 85), so a flat 200 ms
  // a frame read as standing there 0.4 s before the first step (hydrogen 12-03). Like the cycle: each frame is held in
  // proportion to the step into the next one, at the cycle's body speed, never under START_FLOOR so a pose still reads.
  // The old start (the three other casts) keeps 200 ms until their M171 clips land.
  if (cat.clip === 'walk-start' && WSET) {
    const next = cat.i + 1 < c.dx.length ? c.dx[cat.i + 1] : WK.entryFrom['walk-start'][0];
    return Math.max(START_FLOOR, Math.abs(next) * WK.ms * WK.dx.length / L_CYCLE);
  }
  // walk cycle: each frame is held in proportion to the step taken when it flips to the next one, so the body moves
  // at one speed while the planted paws keep their measured dx (守望猫 12-02 #005470: the drawn steps are 37/86/91/75
  // and a flat 200 ms made him hitch once a cycle; the precedent is 11-17 #000656)
  if (cat.clip === "walk") return c.ms * c.dx.length * c.dx[(cat.i + 1) % c.dx.length] / L_CYCLE;
  return c.ms;
}
// a walk of d px: n whole cycles between start and stop, every step scaled by f so he stops exactly on the spot
function fitWalk(dpx) {
  const D = dpx / V.k; let best = null;
  for (let c = 0; c < 40; c++) { const f = D / walkLen(c); if (!best || Math.abs(Math.log(f)) < Math.abs(Math.log(best.f))) best = { c, f }; if (walkLen(c) > D * 1.5) break; }
  best.f = clamp(best.f, 0.6, 1.6); return best;
}
function startWalk(st) { cat.walk = { ...fitWalk(Math.abs(st.x - cat.fx)), x: st.x }; S.walks.push({ d: Math.round(Math.abs(st.x - cat.fx)), c: cat.walk.c, f: +cat.walk.f.toFixed(3) }); cat.path.shift(); play('walk-start'); }
// a jump (JUMP packs): the clip is drawn in place, walk-stand to walk-stand; between its take-off and landing frames the
// page carries his paws along a parabola from this line to the next, x linear in time (the default cast's hop, minus
// the sprite rotation: the whole-cat art already leans into the leap). The air is stretched with the distance.
const jumpName = st => { const A = seg(cat.seg), B = seg(st.to); return A && B && B.y < A.y - 4 ? 'jump-up' : 'jump-down'; };
// which way to face for a jump: the jump's own way when it goes sideways; straight up or down, the way the whole path ends
// (going down the sidebar he faces into the list, not off its edge: hydrogen 12-05)
function jumpFacing(st) {
  const d = st.x1 - cat.fx; if (Math.abs(d) > 0.25 * S.size) return Math.sign(d);
  const last = cat.path && cat.path[cat.path.length - 1], fin = last ? (last.type === 'hop' ? last.x1 : last.x) : st.x1;
  return Math.abs(fin - cat.fx) > 0.25 * S.size ? Math.sign(fin - cat.fx) : cat.facing;
}
const BRIDGE = 'jump-rebound';
const nextJump = () => { const nx = cat.path && cat.path[0]; return nx && nx.type === 'hop' ? nx : null; };
// landed and the path goes on with another jump the same way: from the best-matching frame straight into the next one
function rebound() {
  const h = cat.hop, nx = h.phase === 'landed' && nextJump(); if (!nx) return false;
  // the bridge (jump-rebound, crouched all the way) where the pack found clean cuts at both ends: landing crouch ->
  // bridge -> the next jump's take-off crouch (12-05 hydrogen: between chained jumps he stood up for 0.17 s)
  const A = C[h.name], B = C[jumpName(nx)];
  if (C[BRIDGE] && A.bridgeAt != null && B.bridgeInto != null && jumpFacing(nx) === cat.facing) {
    if (cat.i <= A.bridgeAt) return false;
    cat.hop = null; cat.bridge = { nx }; play(BRIDGE); return true;
  }
  const r = (C[h.name].rebound || {})[jumpName(nx)]; if (!r || cat.i <= r[0] || jumpFacing(nx) !== cat.facing) return false;   // frame a has been drawn: cut on the next one
  cat.hop = null; startJump(nx, r[1]); return true;
}
function startJump(st, at = 0) {
  const A = seg(cat.seg), B = seg(st.to); if (!A || !B) { cat.path = null; return decide('ST', 'jump'); }
  const name = jumpName(st);
  cat.hop = { name, from: cat.seg, to: st.to, x1: st.x1, phase: 'pre', as: 1, chained: at > 0 }; cat.path.shift();
  S.jumps.push({ name, from: cat.seg, to: st.to, dy: Math.round(B.y - cat.fy), dx: Math.round(st.x1 - cat.fx) });
  if (S.jumps.length > 200) S.jumps.shift();
  play(name, at);
}
function jumpBeat() {
  const h = cat.hop, c = C[h.name];
  if (cat.i === c.takeoff && h.phase === 'pre') {
    const B = seg(h.to); if (!B) { cat.hop = null; return; }
    h.x0 = cat.fx; h.y0 = cat.fy; const dy = Math.abs(B.y - h.y0), dx = Math.abs(h.x1 - h.x0);
    // the air stretched with the distance, less than the default cast's (hydrogen 12-05: 1.3-1.5x too slow, the down
    // jump floaty); his height is S.size x HR
    const up = h.name === 'jump-up', z = S.size * HR;
    h.as = up ? clamp(0.85 + dy / (5 * z) + dx / (8 * z), 1, 1.5) : clamp(0.8 + dy / (6 * z) + dx / (8 * z), 0.9, 1.3);
    h.dur = (c.landing - c.takeoff) * 1000 / c.fps / c.speed * h.as; h.t0 = S.simT - cat.acc;
    h.H = (up ? 0.15 : 0.18) * S.size;   // apex above the higher end: up, a small overshoot; down, a little lift then a fall
    h.phase = 'air'; cat.seg = null;
  } else if (cat.i === c.landing && h.phase === 'air') {
    const B = seg(h.to); cat.fx = h.x1; cat.fy = B ? B.y : h.y0; cat.seg = h.to; h.phase = 'landed';
  }
}
function updateAir() {
  const h = cat.hop, B = seg(h.to), y1 = B ? B.y : h.y0, u = clamp((S.simT - h.t0) / h.dur, 0, 1);
  const a = y1 - h.y0, top = Math.min(h.y0, y1) - h.H, P = h.y0 - top;
  const k = (a + 2 * P) + Math.sqrt(Math.max(0, (a + 2 * P) * (a + 2 * P) - a * a));
  cat.fx = h.x0 + (h.x1 - h.x0) * u; cat.fy = h.y0 + a * u - k * u * (1 - u);
}
// ---- on the wall (CLIMB packs). cat.wall while he is off the lines: { side, to: the line he gets off at or 'bar',
// shimmy: cycles along the bar still to go, run: the climb / shimmy loop he is in, off / drop: getting off }.
//   mount     ws-to-climb, in place; between its take-off and settle frames the page carries him onto the wall anchor
//             (sideways, whatever the walk left over) and up by its lift, so his tail never dips under the line he left
//   climb     the 4-frame loop, whole cycles from frame 0 (the climb hub) to frame 0, each step scaled by f to end on the
//             height he wants; down = the loop backwards (tail first, as cats come down a trunk)
//   get off   ws-to-climb played backwards at the line (the mount undone: he lets go of the wall and lands standing)
//   the bar   climb-to-hang in place under the top line, a beat on the hang hub, the shimmy loop (the art goes left;
//             mirrored by cat.facing it goes right), then hang-drop: from its release frame to its landing frame the page
//             drops him onto the line below, falling from rest (DROP_G)
// A new goal on the wall: climbing, he gets off at the new goal's line (or the floor) at the next frame 0; hanging, he
// lets go at the next frame 0 onto the goal's line if it is under him, else the floor. Mount, get-off, climb-to-hang and
// the drop play to their end first.
function startClimb(st) {
  const L = st.to === 'bar' ? seg('top') : seg(st.to); if (!L) { cat.path = null; return decide('ST', 'climb'); }
  cat.path.shift();
  if (st.trip) st.trip.done = true;
  cat.wall = { side: st.side, to: st.to, shimmy: st.trip ? st.trip.shimmy : 0, fetch: !!(st.trip && st.trip.fetch), x0: cat.fx, y0: cat.fy, run: null, off: null, drop: null, down: !!st.down };
  S.climbs.push({ from: cat.seg, to: st.to, side: st.side, carried: Math.round(wallFx(st.side) - cat.fx), dy: Math.round((st.to === 'bar' ? hangFy() : L.y) - cat.fy), trip: !!st.trip, headFirst: !!st.down });
  if (S.climbs.length > 100) S.climbs.shift();
  cat.seg = null; play(st.down ? 'ws-to-climb-down' : 'ws-to-climb');
}
const ease = u => u * u * (3 - 2 * u);
function mountU() { const c = C['ws-to-climb']; return ease(clamp((cat.i - c.takeoff) / (c.settle - c.takeoff), 0, 1)); }
// each displayed frame of a wall clip: where his anchor is
function wallBeat() {
  const W = cat.wall, c = clip();
  if (cat.clip === 'ws-to-climb' && !W.off) { const e = mountU(); cat.fx = W.x0 + (wallFx(W.side) - W.x0) * e; cat.fy = W.y0 - C['ws-to-climb'].lift * V.k * e; }
  // head first over the edge: between leave and onWall the page carries him onto the wall anchor and down by drop (his top
  // at the line he left once he clings to the wall below it)
  else if (cat.clip === 'ws-to-climb-down') { const e = ease(clamp((cat.i - c.leave) / (c.onWall - c.leave), 0, 1)); cat.fx = W.x0 + (wallFx(W.side) - W.x0) * e; cat.fy = W.y0 + c.drop * V.k * e; }
  // off the wall onto the line below: his anchor lift[i] above it every frame up to the landing (the lowest paw of the
  // frames still to come touching it), so he reaches down, steps onto it and never sinks through it
  else if (cat.clip === 'climb-down-to-ws' && W.off) {
    const L = seg(W.off.line), y = L ? L.y : W.off.y; cat.fx = wallFx(W.side);
    if (cat.i < c.landing) cat.fy = y - c.lift[cat.i] * V.k; else { cat.fy = y; cat.seg = W.off.line; }
  }
  else if (cat.clip === 'hang-drop' && W.drop) {
    const D = W.drop;
    if (cat.i === c.release && !D.t0) {
      const L = seg(D.line); D.y0 = cat.fy; D.y1 = L ? L.y : cat.fy;
      const z = S.size * HR, h = Math.max(0, D.y1 - D.y0) / z;   // in his heights
      // never quicker than the drawn fall at the clip's speed
      D.dur = Math.max((c.landing - c.release) * 1000 / c.fps / c.speed, 1000 * Math.sqrt(2 * h / DROP_G));
      D.t0 = S.simT - cat.acc; D.air = true;
    } else if (cat.i === c.landing && D.air) { D.air = false; cat.fy = D.y1; cat.seg = D.line; }
  }
}
function updateDrop() { const D = cat.wall.drop, u = clamp((S.simT - D.t0) / D.dur, 0, 1); cat.fy = D.y0 + (D.y1 - D.y0) * (DROP_V0 * u + (1 - DROP_V0) * u * u); }
// the loops: on frame 0 he may leave (the run is done, or a new goal); otherwise one step, at its measured size
function climbTick() {
  const W = cat.wall, R = W.run, c = C[cat.clip], L = c.frames.length;   // the climb loop, or the head-first one
  if (cat.i === 0) { if (R.n <= 0 || cat.goalVer !== S.goalVer) return wallNext(c.frm, cat.clip); R.n--; }
  if (R.dir > 0) { cat.i = (cat.i + 1) % L; cat.fy += c.dy[cat.i] * R.f * V.k; }
  else { cat.fy -= c.dy[cat.i] * R.f * V.k; cat.i = (cat.i + L - 1) % L; }
  cat.fx = wallFx(W.side);
}
function shimmyTick() {
  const R = cat.wall.run, c = C.shimmy, L = c.frames.length;
  if (cat.i === 0) { if (R.n <= 0 || cat.goalVer !== S.goalVer) return wallNext('HANG', 'shimmy'); R.n--; }
  cat.i = (cat.i + 1) % L; cat.fx += c.dx[cat.i] * V.k * cat.facing;
}
// how long the loop frame on screen is held: in proportion to the step into the next one (the walk's rule: even speed)
function loopMs() {
  const c = clip(), L = c.frames.length, R = cat.wall && cat.wall.run;
  if (cat.clip === 'climb') { const s = R && R.dir < 0 ? c.dy[cat.i] : c.dy[(cat.i + 1) % L]; return CLIMB_MS * L * s / sum(c.dy); }
  if (cat.clip === 'climb-down') return CLIMB_DOWN_MS * L * c.dy[(cat.i + 1) % L] / sum(c.dy);
  return SHIMMY_MS * L * Math.abs(c.dx[(cat.i + 1) % L]) / Math.abs(sum(c.dx));
}
// whole climb cycles to the height toFy, each step scaled by f (paws stay on the wall: f is within a few % on any real run)
function startRun(toFy) {
  const head = cat.wall.down, d = cat.fy - toFy, cyc = head ? downCycPx() : climbCycPx(), n = Math.max(1, Math.round(Math.abs(d) / cyc));
  // head first the loop only goes down (forwards); head up it goes up, or backwards down (turning round mid-climb)
  cat.wall.run = { n, f: Math.abs(d) / (n * cyc), dir: head ? 1 : d >= 0 ? 1 : -1 };
  S.climbs.push({ run: head ? 'down' : cat.wall.run.dir > 0 ? 'up' : 'down', headFirst: !!head, cycles: n, f: +cat.wall.run.f.toFixed(3), px: Math.round(Math.abs(d)) });
  play(head ? 'climb-down' : 'climb', 0);
}
// head first he only goes down: the goal's line when it is under him, else the nearest wall line under him (he plans on
// from there), else the floor
function downTarget() {
  const t = wallTarget(), s = seg(t), off = offDownPx();
  if (s && s.y - off >= cat.fy - 1) return t;
  const under = T.list.filter(q => wallLine(q, cat.wall.side) && q.y - off >= cat.fy - 1).sort((a, b) => a.y - b.y)[0];
  return under ? under.id : 'floorL';
}
// where to get off for the goal he has now: its line when this side of the wall reaches it, else the floor
function wallTarget() { const t = targetOf(), s = t && seg(t.seg); return s && wallLine(s, cat.wall.side) ? s.id : 'floorL'; }
// the line under him to let go onto: the goal's line when it is under him, else the floor (else the lowest line there)
function dropLine() {
  const x = cat.fx, t = targetOf(), under = s => s && !s.blocked && s.y > cat.fy && x >= s.x0 - tolFor(s.id) && x <= s.x1 + tolFor(s.id);
  const g = t && seg(t.seg); if (under(g)) return g;
  const fl = seg('floorL'); if (under(fl)) return fl;
  return T.list.filter(under).sort((a, b) => b.y - a.y)[0] || fl;
}
function wallNext(hub, from) {
  const W = cat.wall;
  if (cat.goalVer !== S.goalVer) { cat.goalVer = S.goalVer; cat.path = null; W.to = W.down ? downTarget() : W.to === 'bar' && hub === 'CLIMB' && S.goal.kind === 'idle' && S.idle && S.idle.trip ? 'bar' : wallTarget(); W.shimmy = 0; }
  if (hub === 'ST') {   // standing on a line again (got off, or landed); from a fetch, straight after the ball he knocked down
    cat.wall = null;
    if (W.fetch && gift && gift.kind === 'ball' && ball && !ball.held && !ball.ceil && cat.seg === 'floorL') {
      gift = null; cat.play = { mode: 'ball', phase: 'stand', gift: true, hit: true, wiggles: 0, w: 0 };
      S.plays.push({ mode: 'ball', fetched: true, t: Math.round(S.simT), ball: Math.round(ball.x) }); if (S.plays.length > 100) S.plays.shift();
      return playDecide('ST', from);
    }
    return decide('ST', from);
  }
  if (hub === 'CLIMBD') {   // head down on the wall: down to just above the line, then off onto it
    const L = seg(W.to) || seg('floorL'), y = L.y - offDownPx();
    if (Math.abs(cat.fy - y) > 0.3 * downCycPx()) return startRun(y);
    W.off = { line: L.id, y: L.y };
    return play('climb-down-to-ws');
  }
  if (hub === 'CLIMB') {
    if (W.to === 'bar') { if (Math.abs(cat.fy - hangFy()) > 0.5) return startRun(hangFy()); return play('climb-to-hang'); }
    const L = seg(W.to) || seg('floorL'), y = L.y - liftPx();
    if (Math.abs(cat.fy - y) > 0.3 * climbCycPx()) return startRun(y);
    W.off = { line: L.id, y: L.y, fy0: cat.fy };
    cat.last = cat.clip; cat.clip = 'ws-to-climb'; cat.i = C['ws-to-climb'].frames.length - 1; cat.rev = true; cat.loops = 0; cat.exitRun = null; cat.fix = null;
    return;
  }
  if (hub === 'HANG') {
    if (from === 'climb-to-hang') return hold('HANG', 250);   // a beat hanging before he moves
    if (W.shimmy > 0) { W.run = { n: W.shimmy }; W.shimmy = 0; return play('shimmy', 0); }
    if (W.fetch && knockBall()) { W.fetch = 'knocked'; return hold('HANG', 260); }   // a swipe ahead: it falls; a beat, then after it
    W.drop = { line: dropLine().id };
    S.drops.push({ to: W.drop.line, x: Math.round(cat.fx), dy: Math.round(seg(W.drop.line).y - cat.fy) }); if (S.drops.length > 100) S.drops.shift();
    return play('hang-drop');
  }
}
// getting off: ws-to-climb backwards from its last frame; the lift comes off between its settle and take-off frames
function revStep() {
  const W = cat.wall;
  if (cat.i <= 0) { cat.rev = false; const L = seg(W.off.line); cat.seg = W.off.line; if (L) cat.fy = L.y; return decide('ST', 'ws-to-climb'); }
  cat.i--;
  const e = mountU(), L = seg(W.off.line), y = L ? L.y : W.off.y;
  cat.fy = y + (W.off.fy0 - y) * e; cat.fx = wallFx(W.side);
  if (cat.i <= C['ws-to-climb'].takeoff) cat.seg = W.off.line;   // paws on the line again
}

// the jump placeholder: out over 200 ms, moved, in over 200 ms, standing (ST hub) all the while
function startFade(st) {
  cat.fade = { phase: 'out', t0: S.simT, to: st.to, x1: st.x1 }; cat.path.shift();
  S.fades.push({ from: cat.seg, to: st.to, dy: Math.round((seg(st.to) || {}).y - cat.fy), dx: Math.round(st.x1 - cat.fx) });
  hold('ST', 1e9);
}
function stepFade() {
  const f = cat.fade, u = (S.simT - f.t0) / FADE_MS;
  if (f.phase === 'out') { cat.alpha = clamp(1 - u, 0, 1); if (u >= 1) { const B = seg(f.to); cat.seg = f.to; cat.fx = f.x1; if (B) cat.fy = B.y; f.phase = 'in'; f.t0 = S.simT; } return; }
  cat.alpha = clamp(u, 0, 1); if (u >= 1) { cat.alpha = 1; cat.fade = null; cat.holdMs = 0; decide('ST', 'fade'); }
}

// ---- goals
function setGoal(g) { S.goal = g; S.goalVer++; }
function targetOf(g = S.goal) {
  if (g.kind === 'idle') return S.idle ? spotXY(S.idle.spot) : null;
  return null;
}
const atTarget = t => !t || (cat.seg === t.seg && Math.abs(cat.fx - t.x) <= tolFor(t.seg));
// his resting places: three along the floor (as fractions of its width) and, once he has a box, its top. Other keys
// ('here' where a play left him, 'trip' where a drop lands, 'forced' from a test) are offsets along their line.
const SPOTS = Object.freeze({ L: 0.2, M: 0.5, R: 0.8 });
const FLOOR_SPOTS = new Set(Object.keys(SPOTS));
function spotXY(sp) {
  const s = seg(sp.seg); if (!s) return null;
  const x = SPOTS[sp.key] != null ? V.W * SPOTS[sp.key] : sp.key === 'boxtop' ? (s.x0 + s.x1) / 2 : s.x0 + (sp.off || 0);
  return { seg: s.id, x: clamp(x, s.x0, s.x1) };
}
function idleSpots() {
  const out = Object.keys(SPOTS).map(key => ({ key, seg: 'floorL' }));
  if (seg('box')) out.push({ key: 'boxtop', seg: 'box' });
  return out;
}
function spotRect(sp) {
  const p = spotXY(sp), s = p && seg(p.seg); if (!s) return null;
  return { x: p.x - 0.45 * S.size, y: s.y - 1.05 * S.size, w: 0.9 * S.size, h: 1.05 * S.size };
}
const hits = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
function startIdle(opts = {}) {
  const here = { x: cat.fx, y: cat.fy };
  let cands = idleSpots();
  if (opts.away) cands = cands.filter(sp => { const r = spotRect(sp); return r && !hits(r, opts.away) && (!S.idle || sp.key !== S.idle.spot.key); });
  const d = sp => { const p = spotXY(sp), s = p && seg(p.seg); return s ? Math.hypot(p.x - here.x, s.y - here.y) : 1e9; };
  cands.sort((a, b) => d(a) - d(b));
  const spot = cands[0] || { key: 'M', seg: 'floorL' };
  S.idle = { spot, arrived: false, relocateAt: Infinity, since: S.simT, napped: false, lastIdle: null };
  setGoal({ kind: 'idle' });
}
function relocate() {
  if (CLIMB && rnd() < 1 / TRIP_EVERY) { const tr = makeTrip(); if (tr) return startTrip(tr); }
  const I = S.idle, opts = idleSpots().filter(sp => sp.key !== I.spot.key);
  const pick = opts[Math.floor(rnd() * opts.length)] || I.spot;
  S.idle = { ...I, spot: pick, arrived: false, relocateAt: Infinity, napped: false, trip: null };
  setGoal({ kind: 'idle' });
}
// how long he stays at a resting place before he moves on: 16-26 s on the page; on the desktop, beside your work, longer
const RELOCATE_MS = [25000, 45000];
const tripPending = () => CLIMB && S.goal.kind === 'idle' && !!S.idle && !!S.idle.trip && !S.idle.trip.done;

// ---- the brain: called when a clip ends on a hub, when a held hub frame is over, and when an idle reaches its exit
function decide(hub, from) {
  if (cat.wantReact) { const why = cat.wantReact, n = reactFor(why, hub); cat.wantReact = null; if (n) return startReact(n, why); }
  if (cat.wall) return wallNext(hub, from);
  if (hub === 'WALK' && cat.walk) { if (cat.goalVer !== S.goalVer) cat.walk.c = 0; return play('walk', WALK_ENTER); }
  if (cat.play) return playDecide(hub, from);
  if (hub === 'CROUCH') return playBack('ws-to-crouch');   // never left crouching or pinning without a play
  if (hub === 'PIN') return play('pounce-to-ss');
  if (cat.goalVer !== S.goalVer) { cat.path = null; cat.goalVer = S.goalVer; }
  const tgt = targetOf();
  if (tgt && (tripPending() || !atTarget(tgt))) {
    if (!cat.path) cat.path = plan(cat.seg, cat.fx, tgt);
    if (cat.path && cat.path.length) return move(hub);
  }
  cat.path = null;
  return act(hub, from);
}
function stepDir(st) { return Math.sign((st.type === 'hop' ? st.x1 : st.x) - cat.fx) || cat.facing; }
function move(hub) {
  const st = cat.path[0], d = stepDir(st), walkTurn = st.type === 'walk' && d !== cat.facing;
  cat.act = 'move';
  switch (hub) {
    // facing front: the old set turns either way here; the M171 set stands up as he is and turns round standing (ws-turn),
    // since the front sit's mirror overlaps it only 0.81 (小导演: a 0.2 silhouette pop leaving a draft away from his side)
    case 'FS': if (!WSET && st.type === 'walk') cat.facing = d; else if (!WSET && st.type === 'climb') cat.facing = st.side;
               return play(WSET ? 'fs-to-ws' : 'fs-to-ss');
    case 'SS': if (WSET) return play(UP);                                          // up first; turning round is the stand's (ws-turn)
               return play(walkTurn ? 'ss-to-fs' : 'ss-to-st');                    // old set, the wrong way round: via the front sit
    case 'LOAF': return play('loaf-to-ss');                                        // up from a loaf (奶盖 12-02 drew loaf-to-ss)
    case 'NAP': return play('nap-to-ss');
    case 'ST': if (st.type === 'climb') return cat.facing !== st.side ? play('ws-turn') : startClimb(st);   // the wall on the side he faces
               if (st.type === 'hop') {
                 if (!JUMP) return startFade(st);
                 if (jumpFacing(st) !== cat.facing) return play('ws-turn');   // face the way he leaps (or where the path ends)
                 return startJump(st);
               } if (walkTurn) return play(WSET ? 'ws-turn' : DOWN); return startWalk(st);
    case 'WALK': return play('walk', WALK_ENTER);
  }
}
function act(hub, from) {
  const g = S.goal;
  if (hub === 'WALK') { cat.walk = cat.walk || { c: 0, f: 1 }; cat.walk.c = 0; return play('walk', WALK_ENTER); }
  if (hub === 'ST') return play(keptTurn() && WSET ? 'ws-turn' : DOWN);
  if (g.kind === 'idle') return idleAct(hub, from);
  if (hub === 'LOAF') return play('loaf-to-ss');
  if (hub === 'NAP') return play('nap-to-ss');
  if (hub === 'SS') return play('ss-to-fs');
  cat.act = 'idle'; return playIdle('FS');
}
function playIdle(hub) {
  const opts = IDLES[hub], I = S.idle || {};
  let pick = opts[Math.floor(rnd() * opts.length)];
  if (opts.length > 1 && pick === I.lastIdle) pick = opts[(opts.indexOf(pick) + 1) % opts.length];
  if (S.idle) S.idle.lastIdle = pick;
  return play(pick);
}
// idle: whole loops of his own idles where he is, a hub frame between them; now and then down a pose (side sit, loaf,
// nap) and back up; after a while to the other resting place
function idleAct(hub, from) {
  const I = S.idle, justArrived = !I.arrived; cat.act = 'idle';
  // 自主活动 off (S.behavior): he starts nothing of his own (no draft, ball, settling, grooming, no moving on); he idles
  // where he is and still answers your hand and what you give him
  if (!I.arrived) {
    I.arrived = true; I.since = S.simT; I.relocateAt = S.simT + rr(RELOCATE_MS[0], RELOCATE_MS[1]);
    if (S.behavior) { rollDraft(I, S.simT); rollExtras(I); } else Object.assign(I, { draft: false, ball: false, settle: false, groom: false });
  }
  const fromLoop = from && C[from] && (C[from].kind === 'hub' || C[from].kind === 'idle');
  if (S.behavior && S.simT >= I.relocateAt && (hub === 'FS' || hub === 'SS')) { relocate(); return decide(hub, from); }
  const r = rnd(), draftDue = DRAFT && I.draft && !I.drafted;
  const settleDue = I.settle && !I.settled && S.simT - I.since < SETTLE_WITHIN, groomDue = I.groom && !I.groomed;
  switch (hub) {
    // just arrived on a settling stint: he turns to you and settles in first (sit-settle), then whatever comes next.
    // A draft stint: once he faces you (straight after turning to you, or after a loop), the sheet; from a side-sit loop
    // he turns to you first
    case 'FS': if (S.pinFS) return playIdle('FS');   // the recordings' hook: front-sit idles only
               if (takeUpKept('FS')) return;
               if (I.giftDraft) { I.giftDraft = false; if (draftDue && startDraft()) return; }   // you gave him his sheet
               if (settleDue && (justArrived || from === 'ss-to-fs')) { I.settled = true; return startExtra('sit-settle'); }
               if (draftDue && (fromLoop || from === 'ss-to-fs') && startDraft()) return;
               if (fromLoop && r < 0.35) return play('fs-to-ss'); return playIdle('FS');
    case 'SS':
      if (takeUpKept('SS')) return;
      if (settleDue && justArrived) return play('ss-to-fs');
      if (draftDue && (fromLoop || I.giftDraft)) return play('ss-to-fs');
      if (I.ball && !I.balled && fromLoop && startBat()) return;   // a ball stint: he bats it, then goes after it
      // a grooming stint: after a side-sit loop he licks his paw and wipes his face (groomLoop GROOM_ROUNDS more times)
      if (groomDue && fromLoop) { I.groomed = true; return startExtra('ss-groom', GROOM_ROUNDS[0] + Math.floor(drnd() * (GROOM_ROUNDS[1] - GROOM_ROUNDS[0] + 1))); }
      if (fromLoop && !I.napped && S.simT - I.since > 6000 && r < 0.35) { I.napped = true; return play('ss-to-loaf'); }
      if (fromLoop && r > 0.75) return play('ss-to-fs');
      return playIdle('SS');
    case 'LOAF': if (draftDue && I.giftDraft) return play('loaf-to-ss'); if (fromLoop && r < 0.5) return play('loaf-to-nap'); return playIdle('LOAF');
    case 'NAP': if (draftDue && I.giftDraft) return play('nap-to-ss'); if (fromLoop && r < 0.5) return play('nap-to-ss'); return playIdle('NAP');
    default: return play(DOWN);
  }
}
// a new goal while he plays an idle loop: the nearest exit (fewer frames, forward or backward) at 2x, then the next clip
function startExitRun() {
  const c = clip(), i = cat.i; let best = null;
  for (const e of c.exits) { const d = e - i; if (!best || Math.abs(d) < Math.abs(best.d) || (Math.abs(d) === Math.abs(best.d) && d > 0)) best = { e, d }; }
  cat.exitRun = { e: best.e, dir: Math.sign(best.d), from: i };
  S.exitLog.push({ clip: cat.clip, from: i, exit: best.e, frames: Math.abs(best.d), dir: best.d > 0 ? 'forward' : best.d < 0 ? 'backward' : 'here' });
  if (best.d === 0) { cat.exitRun = null; return decide(c.hub, 'exit'); }
}
// ---- the draft (研究草稿; DRAFT packs). A sheet of his own lies on the line beside him; sitting facing you he reaches out
// with his right front paw (mirrored by facing), pulls it in under his paws and studies it head down (fs-draft, FS -> FS).
//   where   only at the idle spots on the floor line (DRAFT_SPOTS: the sidebar bottom and the page bottom beside it), never
//           on a row (a row means working / waiting for you; a sheet there would read as something wrong with that row).
//           One sheet in the whole page (the coordinator, 12-06), lying where he last left it, drawn behind him (he sits
//           on or by it); a draft stint at another spot lays it there and the old one fades out as the new one fades in
//           (he took his paper along)
//   when    about one idle stint in DRAFT_EVERY at such a spot (rolled as he arrives, on its own random stream), not while
//           a reaction runs. The stint lays the sheet on the side he faces (fading in as he settles), its near edge
//           PAPER_INSET canvas px inside where his paw comes down at reachPeak; he turns to face you and plays fs-draft
//   play    before reachPeak the sheet stays put; through pullRange its near edge goes with his paw on the floor (clip.pawX:
//           the rightmost drawn pixel in the 12 rows above the line, measured by build_director.py: the manifest's
//           rightPawTipXCanonPx follows his body's edge after f20), from where the paw came down; studyHold back and forth
//           for STUDY_MS, STUDY_SLOW times slower; the rest back to the front sit, the sheet where he left it. Either order
//           plays: v2 pulls the sheet in and then studies it; v3 (12-06) keeps his paw out on it while he studies (the
//           sheet in front of him, not under him) and the pull is his paw coming back (build_director.py takes v3's
//           phases from the paw as measured, its manifest still names v2's)
//   again   a sheet he has pulled in already (its near edge inside his resting paw) stays under him: no draft there (the
//           reach over a sheet that cannot move read as a missed grab: hydrogen 12-05; studying it where it lies needs a
//           clip without the reach). One he cannot reach (on his other side, or too far) is left alone too
//   leaving a new goal or your hand: out through the clip's exits (forward once the paw has come down, so the pull
//           completes rather than dragging the paw back out over the sheet; before that, the nearest), the sheet stays
const DRAFT_SPOTS = FLOOR_SPOTS;
// PAPER_W: the sheet's width, of his front sit's (64 px: 30 x 18 px). Half read as a memo, faint, mostly hidden once
// pulled in; 0.6 with the firmer shadow read better on both the sidebar and the white page (hydrogen 12-05, stills A/B)
const DRAFT_EVERY = 3, PAPER_W = 0.6, PAPER_INSET = 8, PAPER_FADE_MS = 500, STUDY_MS = [2500, 4000], STUDY_SLOW = 1.6;
const FS_W = (() => { const f = WD.frames[C['hub-FS'].frames[0]]; return f[2] / WD.scale; })();   // canvas px
// the sheet: { key: its spot, seg, rel: near edge in canvas px from the spot's x, side: +1 lies right of its near edge, born };
// oldPaper: the one fading out where he left it before ({ ..., gone: when it started fading })
let paper = null, oldPaper = null;
let studyMsNext = null, draftNextStint = null;   // debug hooks: the next study's length; the next stint drafts (true) or not (false)
const paperAt = key => (paper && paper.key === key ? paper : null);
const paperW = () => PAPER_W * FS_W * V.k;
// on the desktop the sheet's near edge is kept in window px (resize() moves it with the floor)
function paperNear(P) { return Number.isFinite(P.nx) ? P.nx : null; }
function setNear(P, x) { P.nx = x; }
// the sheet lying on the line at y with its near edge at nx (page px; the prop's opaque box)
function paperRect(nx, side, y) {
  const b = WD.props['draft-paper'].body, w = paperW(), h = (b[3] - b[1]) * w / (b[2] - b[0]);
  return { x: side > 0 ? nx : nx - w, y: y - h, w, h };
}
const nearRel = P => (paperNear(P) - cat.fx) * cat.facing / V.k;   // canvas px out from him on the side he faces
// where the near edge is when his paw at reachPeak comes down on it (at least 2 canvas px onto the sheet) and it still
// lies out past his resting paw (not pulled in under him already), else null
function paperReach(P) {
  const D = C['fs-draft'], n = nearRel(P), peak = D.pawX[D.reachPeak] - REFX;
  return P.side === cat.facing && n <= peak - 2 && n >= D.pawX[0] - REFX ? n : null;
}
function layPaper(I, born) {
  const D = C['fs-draft'], L = seg('floorL'), sp = spotXY(I.spot); if (!L || !sp) return null;
  const nx = cat.fx + cat.facing * (D.pawX[D.reachPeak] - REFX - PAPER_INSET) * V.k, r = paperRect(nx, cat.facing, L.y), m = 4;
  if (r.x < m || r.x + r.w > V.W - m) return null;   // the whole sheet on screen
  const b = boxGeom(); if (b && hits(r, { x: b.x0, y: b.top, w: b.w, h: b.h })) return null;   // not under the box
  if (ball && ball.x + ballR() > r.x && ball.x - ballR() < r.x + r.w) return null;   // not on his ball
  if (plane && plane.phase !== 'fly' && plane.x + planeLen() / 2 > r.x && plane.x - planeLen() / 2 < r.x + r.w) return null;   // nor his plane
  if (paper && paper.key !== I.spot.key) oldPaper = { ...paper, gone: born };   // taken along: fades out over there
  return (paper = { key: I.spot.key, seg: L.id, nx, side: cat.facing, born });
}
// on arrival at an idle spot: does this stint draft (and lay the sheet, if the spot has none yet)
function rollDraft(I, born) {
  I.draft = false; I.drafted = false;
  if (putOff()) return;   // something of his still waits (Terra #339; the card): nothing new in its place
  if (!DRAFT || !I.spot || !DRAFT_SPOTS.has(I.spot.key) || cat.seg !== 'floorL') return;
  const forced = draftNextStint; draftNextStint = null;
  if (forced === false || (drnd() >= 1 / DRAFT_EVERY && !forced)) return;
  const P = paperAt(I.spot.key);   // here already: as he left it (pulled in: no second pull); elsewhere or none: laid here
  I.draft = P ? paperReach(P) != null : !!layPaper(I, born);
}
function startDraft(sheet) {
  const I = S.idle, P = sheet || (I && paperAt(I.spot.key)), n = P ? paperReach(P) : null;
  if (n == null || cat.react || cat.wantReact) { if (I) I.draft = false; return false; }
  I.drafted = true; cat.act = 'idle'; S.lastSolo = 'draft'; if (S.resume && S.resume.kind === 'draft') S.resume = null;
  cat.draft = { P, phase: 'in', dir: 1, grab: null, until: 0 };
  S.drafts.push({ spot: P.key, facing: cat.facing, near: +n.toFixed(1), t: Math.round(S.simT) });
  if (S.drafts.length > 100) S.drafts.shift();
  play('fs-draft'); return true;
}
// after each frame he steps forward: the paw comes down on the sheet at reachPeak; through pullRange the sheet goes with it
function paperFollow() {
  const R = cat.draft, c = C['fs-draft'], i = cat.i; if (!R || !R.P) return;
  if (i === c.reachPeak && R.grab == null) R.grab = c.pawX[i] - REFX - nearRel(R.P);   // how far onto the sheet (canvas px)
  if (R.grab == null || i <= c.pullRange[0] || i > c.pullRange[1]) return;
  const n = Math.min(nearRel(R.P), c.pawX[i] - REFX - R.grab);   // only ever towards him
  setNear(R.P, cat.fx + cat.facing * n * V.k);
}
function draftStep() {
  const R = cat.draft, c = clip(), H = c.studyHold, last = c.frames.length - 1;
  if (R.phase === 'study') {
    if (S.simT < R.until) { if (cat.i >= H[1]) R.dir = -1; else if (cat.i <= H[0]) R.dir = 1; cat.i += R.dir; return; }
    R.phase = 'out';
  }
  if (cat.i >= last) return endDraft();
  cat.i++; paperFollow();
  if (R.phase === 'in' && cat.i >= H[0]) {
    R.phase = 'study'; R.dir = 1;
    R.until = S.simT + (studyMsNext != null ? studyMsNext : STUDY_MS[0] + (STUDY_MS[1] - STUDY_MS[0]) * drnd()); studyMsNext = null;
  }
}
// to an exit: DRAFT_EXIT_X (from the study his head comes all the way up, which at an idle loop's 2x snapped upright in
// 0.4 s: hydrogen 12-05), 3x when your hand waits
const DRAFT_EXIT_X = 1.5;
function draftMs() {
  const c = clip(), base = 1000 / c.fps / c.speed;
  if (cat.exitRun) return base / (cat.wantReact ? 3 : DRAFT_EXIT_X);
  return cat.draft.phase === 'study' ? base * STUDY_SLOW : base;
}
function endDraft() { cat.draft = null; S.idleLoops++; hold('FS', 450 + 850 * drnd()); }   // as after a whole idle loop
// a new goal or your hand during the draft
function startDraftExit() {
  const c = clip(), i = cat.i; let e = null;
  if (cat.draft.phase !== 'out') cutShort('draft');   // not when he was already done studying it
  if (i > c.reachPeak) e = Math.min(...c.exits.filter(x => x >= i));
  else for (const x of c.exits) if (e == null || Math.abs(x - i) < Math.abs(e - i) || (Math.abs(x - i) === Math.abs(e - i) && x > i)) e = x;
  if (!Number.isFinite(e)) e = c.frames.length - 1;
  S.exitLog.push({ clip: cat.clip, from: i, exit: e, frames: Math.abs(e - i), dir: e > i ? 'forward' : e < i ? 'backward' : 'here' });
  if (e === i) { cat.draft = null; return decide('FS', 'exit'); }
  cat.exitRun = { e, dir: Math.sign(e - i), from: i };
}
function drawPapers() {
  if (!DRAFT) return;
  const pr = WD.props['draft-paper'], [ax, ay, aw, ah, aid] = pr.tile, atlas = atlases[aid || 0], b = pr.body, c = pr.crop; if (!atlas) return;
  const s = paperW() / (b[2] - b[0]);
  if (oldPaper && S.simT - oldPaper.gone >= PAPER_FADE_MS) oldPaper = null;
  // a soft shadow lifts the cream sheet off the cream page (hydrogen 12-05: faint, low contrast); in device px
  ctx.save(); ctx.shadowColor = 'rgba(92,60,30,0.5)'; ctx.shadowBlur = 1.5 * V.dpr; ctx.shadowOffsetY = 0.8 * V.dpr;
  for (const P of [oldPaper, paper]) {
    if (!P) continue;
    const L = seg(P.seg), nx = paperNear(P), a = P.gone != null ? clamp(1 - (S.simT - P.gone) / PAPER_FADE_MS, 0, 1) : clamp((S.simT - P.born) / PAPER_FADE_MS, 0, 1);
    if (!L || nx == null || a <= 0) continue;
    const y = L.y - (b[3] - c[1]) * s;   // its opaque bottom on the line
    ctx.globalAlpha = a;
    if (P.side > 0) ctx.drawImage(atlas, ax, ay, aw, ah, nx - (b[0] - c[0]) * s, y, aw * s, ah * s);
    else { ctx.save(); ctx.translate(nx + (b[0] - c[0]) * s, y); ctx.scale(-1, 1); ctx.drawImage(atlas, ax, ay, aw, ah, 0, 0, aw * s, ah * s); ctx.restore(); }   // mirrored: near edge on its right
  }
  ctx.restore(); ctx.globalAlpha = 1;
}
// ---- the extra idle clips (batch 4, 小导演 12-05): whole-cat clips from a hub back to it, played as one of his idle
// choices at an idle spot (EXTRA_SPOTS); rolled per stint as he arrives, on the draft's own random stream:
//   sit-settle   about one stint in SETTLE_EVERY: just arrived, he turns to you and fluffs his chest, tucks his tail in
//                (only within SETTLE_WITHIN of arriving)
//   ss-groom     about one stint in GROOM_EVERY: after a side-sit loop he licks his paw and wipes his face, then goes
//                over groomLoop GROOM_ROUNDS more times, then sits as before. Round and round when the pack says the cut
//                from groomLoop's end to its start passes the seam rule (clip.loopWrap: v3 12-06, the paw stays up, the
//                loop ends on its own first frame), else back and forth (v2: that cut failed on the face, 9.2 over 3.8).
//                Two more rounds (three wipes, 7 s) read as mechanical and long (hydrogen 12-06): at most one. The paw
//                coming down after groomLoop (GROOM_SLOW: frames after its end) runs slower: at 1x it dropped abruptly
//   loaf-daydream  one more LOAF idle loop (build_director.py packs it as one), picked like the others
// A new goal or your hand: out through the clip's exits like an idle loop (the nearest, 2x; 3x when your hand waits).
const EXTRA_SPOTS = FLOOR_SPOTS;
const SETTLE_EVERY = 3, SETTLE_WITHIN = 6000, GROOM_EVERY = 4, GROOM_ROUNDS = [0, 1], GROOM_SLOW = [4, 12, 1.5];
let extrasNext = null;   // debug hook: the next stint's { settle, groom } (true / false), else the dice
function rollExtras(I) {
  const f = extrasNext || {}; extrasNext = null;
  const ok = !!I.spot && EXTRA_SPOTS.has(I.spot.key) && cat.seg === 'floorL';
  const a = drnd(), b = drnd(), c = drnd();   // all always drawn, so a forced roll does not shift the dice after it
  // a ball stint, never in a stint he studies his sheet in: both lie in front of his paws
  I.ball = ok && BALL && !I.draft && (f.ball != null ? f.ball : c < 1 / BALL_EVERY); I.balled = false;
  if (I.ball && ballReach() == null) {   // a ball stint: the ball is there by the time he looks at it (laid as he sits down)
    const bc = C['ball-bat'], x = cat.fx + cat.facing * (bc.pawX[bc.batContactFrame] - REFX - BALL_INSET + BALL_D / 2) * V.k;
    if (ballFits(x) && !onSheet(x)) placeBall(x, S.simT); else I.ball = false;
  }
  I.settle = ok && !!C['sit-settle'] && (f.settle != null ? f.settle : a < 1 / SETTLE_EVERY); I.settled = false;
  I.groom = ok && !!C['ss-groom'] && !putOff() && (f.groom != null ? f.groom : b < 1 / GROOM_EVERY); I.groomed = false;
}
function startExtra(name, rounds = 0) {
  const c = C[name]; if (!c) return false;
  cat.xa = { name, hub: c.frm, rounds, dir: 1 }; cat.act = 'idle';
  if (name === 'ss-groom') { S.lastSolo = 'groom'; if (S.resume && S.resume.kind === 'groom') S.resume = null; }
  S.extras.push({ name, rounds, t: Math.round(S.simT) }); if (S.extras.length > 100) S.extras.shift();
  play(name); return true;
}
function extraStep() {
  const X = cat.xa, c = clip(), last = c.frames.length - 1, L = c.groomLoop;
  if (L && c.loopWrap && X.rounds > 0 && cat.i >= L[1]) { cat.i = L[0] + 1; X.rounds--; return; }   // L[1] is L[0] again
  if (L && !c.loopWrap && X.rounds > 0 && X.dir > 0 && cat.i >= L[1]) X.dir = -1;
  if (L && X.dir < 0 && cat.i <= L[0]) { X.dir = 1; X.rounds--; }
  if (X.dir < 0) { cat.i--; return; }
  if (cat.i >= last) return endExtra();
  cat.i++;
  if (cat.clip === 'ball-bat') batContact();
}
function extraMs() {
  const c = clip(), base = 1000 / c.fps / c.speed;
  if (cat.exitRun) return base / (cat.wantReact ? 3 : 2);
  const L = c.groomLoop;
  return L && cat.i >= L[1] + GROOM_SLOW[0] && cat.i < L[1] + GROOM_SLOW[1] ? base * GROOM_SLOW[2] : base;
}
function endExtra() { const h = cat.xa.hub; cat.xa = null; S.idleLoops++; hold(h, cat.play ? 100 : 450 + 850 * drnd()); }   // as after a whole idle loop (the ball play goes straight on)
function startExtraExit() {
  const c = clip(), i = cat.i; let e = null;
  if (cat.xa.name === 'ss-groom' && (!c.groomLoop || i <= c.groomLoop[1])) cutShort('groom');   // not once the paw comes down
  for (const x of c.exits) if (e == null || Math.abs(x - i) < Math.abs(e - i) || (Math.abs(x - i) === Math.abs(e - i) && x > i)) e = x;
  S.exitLog.push({ clip: cat.clip, from: i, exit: e, frames: Math.abs(e - i), dir: e > i ? 'forward' : e < i ? 'backward' : 'here' });
  if (e === i) { const h = cat.xa.hub; cat.xa = null; return decide(h, 'exit'); }
  cat.exitRun = { e, dir: Math.sign(e - i), from: i };
}
// ---- the ball (batch 5 with the crouch from batch 4, 小导演 12-06; BALL packs). One paper ball in the page, lying on the
// floor line (only ever there: never on a row), where it last stopped, for the page session; drawn behind him.
//   play    about one idle stint in BALL_EVERY at a floor idle spot, after a side-sit loop: ball-bat. The ball has to lie
//           within his paw's reach on the side he faces (its near edge between his resting paw and where the paw is at
//           batContactFrame); if it does not, it is laid there (the old one fading out where it was, as the sheet does).
//           When his paw (clip.pawX: measured like the draft's, it matches the manifest's floorPawTipXCanonPx) reaches its
//           near edge, it rolls away along the line the way he faces, BALL_ROLL of his side-sit widths, slowing to a stop
//           in ROLL_MS (turning as it goes), stopping at the end of the line. Then he stands up, turns if it went behind
//           him, walks closer only when it lies beyond one pounce, crouches facing it (ws-to-crouch), wiggles 1-2 times
//           (crouch-wait), pounces (ball-pounce, carried by the page) so his front paws come down on it at the pin, holds
//           the pin (PIN_SLOW), and sits up by it (pounce-to-ss). That spot is then where he idles (he does not walk back)
//   pounce  drawn in place: from takeoffFrame the page carries him forward until plant (the front paws' furthest point
//           after they come down, measured: they touch the floor at touch and skid on to it), on a low arc (POUNCE_H of
//           his height) that lands at touch; from plant to pinLandingFrame his front paws stay where they are (the body
//           slides on over them: clip.tip, the paw tip per frame, measured); the pin puts the paw tip BALL_PIN of the
//           ball's width past its centre. The reach: the planted slide (plant to pin) plus up to the leap pose's length
//           (clip.width, the widest frame from take-off to pin: about his length)
//   lure    the old 11-18 rule: a fast swipe of your pointer (LURE_SPEED px/s, mostly sideways) passing in front of him
//           (within LURE_NEAR of his heights, above the floor line, not over him) while he idles sitting on the floor line:
//           he stands, faces it, crouches and wiggles. Another fast swipe within his pounce reach while he crouches (or
//           within LURE_AGAIN of the last one while he is still getting down: he pounces once he is down) = he pounces at
//           it (his paws come down where it crossed, clamped to the line and his reach). Nothing for LURE_GIVEUP after the
//           last swipe, once he has been down LURE_DOWN = he stands up out of the crouch (ws-to-crouch backwards) and idles
//           on. (Getting down takes him ~1.9 s, so a window counted from the first swipe alone was never met). A burst
//           that ends on him (LURE_SETTLE) is your hand coming to him, not a swipe
//   leaving a new goal: crouching, he stands up the way he went down (ws-to-crouch backwards); mid-pounce he lands and
//           sits up first (quicker); batting, out through ball-bat's exits like an idle loop. The ball rolls on regardless
const BALL = !!(C['ball-bat'] && C['ball-bat'].pawX && C['ball-pounce'] && C['ball-pounce'].tip && C['ball-pounce'].plant && C['pounce-to-ss'] && C['ws-to-crouch'] && C['crouch-wait'] && C['hub-CROUCH'] && WD.props && WD.props['paper-ball']);
// BALL_D: its width in canvas px (64 px: 12 px, about his head's third); BALL_INSET: how far his paw comes onto it at contact
// BALL_FADE_MS: laid when the stint starts, fading in as he sits down (laid as the bat began, 0.5 s read as popping in:
// hydrogen 12-06)
const BALL_EVERY = 4, BALL_D = 60, BALL_INSET = 4, BALL_ROLL = [1.5, 3], ROLL_MS = 1100, BALL_PIN = 0.15, BALL_FADE_MS = 800;
// CROUCH_X: the crouch's wiggle, quicker than its idle pace (one wiggle 2 s, not 3)
const CROUCH_X = 1.5, CROUCH_TOY_X = 2.1, POUNCE_H = 0.14, PIN_SLOW = 1.5, LURE_SPEED = 900, LURE_NEAR = 2, LURE_AGAIN = 1200, LURE_GIVEUP = 2600, LURE_DOWN = 1200;
// LURE_SETTLE: a fast burst counts as a swipe only once it has gone on past him: LURE_SETTLE ms after it starts the pointer
// is not on him or right by him (LURE_ON of his height round his outline). A hand brought to him fast to stroke or rub
// him ends there and is not a swipe (12-06: moving in fast to rub his beret put him in the hunting crouch instead)
const LURE_SETTLE = 200, LURE_ON = 0.25;
// WINDUP_X: the pounce's wind-up (up to its take-off) quicker for the lure, so he answers the swipe (0.7 s read as a lag)
const WINDUP_X = 1.6;
// a toy in front of him: mostly straight at it after a beat low (AIM_MS), now and then one wiggle first
const WIGGLE_NONE = 0.6, AIM_MS = [140, 320];
const STANDUP_X = 2.5, STANDUP_FROM = 12;
const SS_W = (() => { const f = WD.frames[C['hub-SS'].frames[0]]; return f[2] / WD.scale; })();   // canvas px
let ball = null, oldBall = null;   // { seg, x: its centre (page px), rot, v (px/s), a, dir, born } / the one fading out
const ballR = () => BALL_D / 2 * V.k;
const kicked = () => !!(cat.play && cat.play.kick);   // a play asked him to leave what he is doing
// how fast an idle loop runs to its exit: 2x; 3x when your hand waits or the lure starts; out of the crouch's wiggle 4x to
// pounce at the lure, 1.5x when he gives up (at 3x the unwinding wiggle snapped into the stand-up: hydrogen 12-06)
function exitX() {
  const P = cat.play;
  if (P && P.mode === 'lure' && cat.clip === 'crouch-wait') return P.go ? 4 : cat.goalVer !== S.goalVer ? 2 : 1.5;
  return cat.wantReact || P ? 3 : 2;
}
// he gives up LURE_GIVEUP after the last swipe, once he has been down at least LURE_DOWN (from his ready time alone he
// wiggled ~3 s: hydrogen 12-06 too long)
const lureDone = P => S.simT - P.t > LURE_GIVEUP && S.simT - (P.ready || S.simT) > LURE_DOWN;
const lureGo = () => !!(cat.play && cat.play.mode === 'lure' && cat.clip === 'crouch-wait' && (cat.play.go || lureDone(cat.play)));
function ballFits(x) {
  const L = seg('floorL'), r = ballR(); if (!L) return false;
  if (x - r < 2 || x + r > V.W - 2) return false;   // on screen
  const b = boxGeom(); return !(b && x + r > b.x0 && x - r < b.x1);   // not under the box
}
// a ball at x would lie on his sheet
function onSheet(x) {
  if (!paper || !Number.isFinite(paper.nx)) return false;
  const r = paperRect(paper.nx, paper.side, 0), m = ballR();
  return x + m > r.x && x - m < r.x + r.w;
}
function placeBall(x, born) {
  if (ball) oldBall = { ...ball, v: 0, gone: born };
  ball = { seg: 'floorL', x, rot: 0, v: 0, a: 0, dir: 0, born, h: 0, vx: 0, vh: 0, air: false, held: false, ceil: false };
}
function rollBall(dir, dist) {
  const T2 = ROLL_MS / 1000; ball.v = 2 * dist / T2; ball.a = ball.v / T2; ball.dir = dir;
  S.rolls.push({ t: Math.round(S.simT), from: Math.round(ball.x), dir, dist: Math.round(dist) }); if (S.rolls.length > 100) S.rolls.shift();
}
function updateBall(dt) {
  if (!ball || ball.held || ball.ceil) return;   // in your hand (pointerMove places it), or stuck under the top edge
  if (ball.air) { flyBall(ball, dt); if (!ball.air && !ball.v) settleBall(); return; }
  if (!ball.v) return;
  const L = seg(ball.seg), r = ballR(), t = dt / 1000, step = Math.max(0, ball.v * t - ball.a * t * t / 2); if (!L) return;
  ball.v = Math.max(0, ball.v - ball.a * t);
  let nx = ball.x + ball.dir * step; const b = boxGeom();
  let lo = r + 2, hi = V.W - r - 2;   // the screen's edges, and the box (it rolls up against its side)
  if (b && ball.x <= b.x0) hi = Math.min(hi, b.x0 - r); else if (b && ball.x >= b.x1) lo = Math.max(lo, b.x1 + r);
  // the end of the line (the screen's edge, the box's side): it stops there. One rolling in from past the edge (a gift)
  // is not stopped by the edge it comes in over
  if ((nx < lo && ball.x >= lo) || (nx > hi && ball.x <= hi)) { nx = clamp(nx, lo, hi); ball.v = 0; }
  ball.rot += (nx - ball.x) / r; ball.x = nx;
  if (!ball.v) { const R = S.rolls[S.rolls.length - 1]; if (R && R.to == null) R.to = Math.round(ball.x); }
}
// ---------------------------------------------------------------- the ball in your hand and in the air (Landy 12-15:
// 「原来的纸团是允许让我丢的，我可以比如丢到天花板上，猫猫去拿」, the 11-16 card's throw brought back). A press on it takes
// it; it follows your hand; let go, it flies on with your hand's speed: gravity, a bounce off the screen's sides, the top
// edge, the box and the floor, and once it is down it rolls out (updateBall's roll). Set against the top edge slowly, it
// sticks there. The card's numbers, in canvas px (x V.k on the page): BALL_G gravity, the bounces, BALL_DEC the roll's
// friction, BALL_THROW the hand's speed it keeps at most, BALL_STICK the slowest let-go that sticks.
const BALL_G = 2600, BALL_DEC = 900, BALL_THROW = [1100, 900, 1100], BALL_STICK = 420, BALL_BOUNCE = { floor: 0.32, side: 0.35, top: 0.3, rest: 220 };
/** the height of the ball's bottom over the floor when its top is at the top edge */
const ballTop = () => { const L = seg('floorL'), t = seg('top'); return L && t ? L.y - t.y - 2 * ballR() : 0; };
// one step of a ball in the air (B: the ball, or a copy when he works out where it will end up)
function flyBall(B, dt) {
  const t = dt / 1000, k = V.k, r = ballR(), top = ballTop(), b = boxGeom(), h0 = B.h;
  B.vh -= BALL_G * k * t; B.x += B.vx * t; B.h += B.vh * t; B.rot += B.vx * t / r;
  if (B.h > top) { B.h = top; if (B.vh > 0) B.vh = -B.vh * BALL_BOUNCE.top; }
  if (B.x < r + 2) { B.x = r + 2; B.vx = Math.abs(B.vx) * BALL_BOUNCE.side; }
  if (B.x > V.W - r - 2) { B.x = V.W - r - 2; B.vx = -Math.abs(B.vx) * BALL_BOUNCE.side; }
  if (b && B.x + r > b.x0 && B.x - r < b.x1 && B.h < b.h) {
    if (h0 >= b.h - 1) {   // onto its lid: a bounce, and off it the nearer way (it never stays up there)
      B.h = b.h; B.vh = B.vh < -BALL_BOUNCE.rest * k ? -B.vh * BALL_BOUNCE.floor : 0;
      const away = Math.sign(B.x - (b.x0 + b.x1) / 2) || 1; if (B.vx * away < 160 * k) B.vx = away * 160 * k;
    } else { const left = B.x < (b.x0 + b.x1) / 2; B.x = left ? b.x0 - r : b.x1 + r; B.vx = (left ? -1 : 1) * Math.abs(B.vx) * BALL_BOUNCE.side; }
  }
  if (B.h <= 0) {
    B.h = 0;
    if (B.vh < -BALL_BOUNCE.rest * k) B.vh = -B.vh * BALL_BOUNCE.floor;
    else { B.vh = 0; B.air = false; B.v = Math.abs(B.vx); B.dir = Math.sign(B.vx); B.a = BALL_DEC * k; B.vx = 0; }   // down: it rolls out
  }
}
/** it came to rest on the floor (from the air or a roll) */
function settleBall() { const R = S.rolls[S.rolls.length - 1]; if (R && R.to == null) R.to = Math.round(ball.x); }
/** where a ball in the air comes down and rolls out to (its flight played ahead on a copy), or null in the hand or up top */
function ballLandX() {
  if (!ball || ball.held || ball.ceil) return null;
  if (!ball.air) return ballRestX();
  const B = { ...ball }; for (let i = 0; i < 400 && B.air; i++) flyBall(B, 16);
  if (B.air) return null;
  const saved = ball; ball = B; const x = ballRestX(); ball = saved; return x;
}
/** a press within reach of the ball takes it (it is small: a little more than its size) */
function ballHit(x, y) {
  if (!ball || !BALL) return false;
  const L = seg('floorL'), r = ballR(); if (!L) return false;
  return Math.hypot(x - ball.x, y - (L.y - ball.h - r)) <= Math.max(r * 1.5, r + 10);
}
function takeBall(x, y) {
  Object.assign(ball, { held: true, air: false, ceil: false, v: 0, vx: 0, vh: 0 });
  if (cat.play && cat.play.mode === 'ball') cat.play.end = true;   // out from under his paws, or from in front of them
  if (gift && gift.kind === 'ball') gift = null;
  holdBall(x, y);
}
function holdBall(x, y) {
  const L = seg('floorL'), r = ballR(); if (!L) return;
  ball.x = clamp(x, r + 2, V.W - r - 2); ball.h = clamp(L.y - y - r, 0, ballTop());
}
/** let go: it flies on with your hand's last speed; set against the top edge slowly it sticks. A throw is a play for him. */
function throwBall(cancelled) {
  const k = V.k, p = S.ptr, t = now(), old = p.hist.find(q => t - q[2] < 120), last = p.hist[p.hist.length - 1];
  let vx = 0, vy = 0;
  if (!cancelled && old && last && last !== old) { const dt = Math.max(16, last[2] - old[2]) / 1000; vx = (last[0] - old[0]) / dt; vy = (last[1] - old[1]) / dt; }
  Object.assign(ball, { held: false, air: true, v: 0, vx: clamp(vx, -BALL_THROW[0] * k, BALL_THROW[0] * k) || 0, vh: clamp(-vy, -BALL_THROW[1] * k, BALL_THROW[2] * k) || 0 });
  if (!cancelled && ball.h >= ballTop() - 2.4 * ballR() && Math.hypot(ball.vx, ball.vh) < BALL_STICK * k) {
    const t0 = seg('top'); Object.assign(ball, { ceil: true, air: false, h: ballTop(), vx: 0, vh: 0, x: clamp(ball.x, t0.x0 + 0.6 * S.size, t0.x1 - 0.6 * S.size) });   // not into a corner
  }
  S.throws.push({ t: Math.round(S.simT), x: Math.round(ball.x), h: Math.round(ball.h), vx: Math.round(ball.vx), vh: Math.round(ball.vh), ceil: ball.ceil, cancelled: !!cancelled });
  if (S.throws.length > 100) S.throws.shift();
  if (!cancelled && !ball.ceil) gift = { kind: 'ball', t: S.simT, thrown: true };   // after it, once he is free
  if (ball.ceil) wantFetch();
}
// ---------------------------------------------------------------- up top: he fetches it (wantFetch). Once he is free he
// goes the idle trip's way (the wall nearer the ball, up to the top line, the hang), shimmies along under the top edge till
// the ball is just ahead of his paws, knocks it loose (it falls), lets go after it and goes after it on the floor. You may
// still take it down yourself before he gets there.
const FETCH_AHEAD = 0.35;   // his heights between him hanging and the ball he knocks loose, the way he shimmies
function wantFetch() { S.fetch = { t: S.simT }; }
function fetchStep() {
  if (!S.fetch) return;
  if (!ball || !ball.ceil) { S.fetch = null; return; }
  if (!CLIMB || cat.play || cat.wall || cat.react || cat.wantReact || cat.pounce || !reactHub() || cat.seg !== 'floorL') return;
  const fl = seg('floorL'), t0 = seg('top'); if (!fl || !t0) { S.fetch = null; return; }
  // the wall that makes the shorter way: walking to it, then hanging along under the top edge (slower, so it counts more)
  const way = sd => Math.abs(wallFx(sd) - cat.fx) + 1.4 * Math.abs(wallFx(sd) - ball.x);
  const side = way(1) <= way(-1) ? 1 : -1, hx = wallFx(side), cyc = shimmyCycPx();
  const end = ball.x + side * FETCH_AHEAD * S.size, n = Math.max(0, Math.round((hx - end) * side / cyc));
  const tr = { side, shimmy: n, dropX: hx - side * n * cyc, done: false, fetch: true };
  S.fetch = null;
  if (S.goal.kind !== 'idle' || !S.idle) startIdle();
  startTrip(tr); S.idle.relocateAt = Infinity;
  S.fetches.push({ t: Math.round(S.simT), ball: Math.round(ball.x), side, shimmy: n, dropX: Math.round(tr.dropX) }); if (S.fetches.length > 100) S.fetches.shift();
}
// hanging at the end of a fetch: the ball comes loose and falls ahead of him; he lets go after it (wallNext)
function knockBall() {
  if (!ball || !ball.ceil) return false;
  Object.assign(ball, { ceil: false, air: true, vx: -cat.wall.side * 90 * V.k, vh: 60 * V.k });
  gift = { kind: 'ball', t: S.simT, fetched: true };
  return true;
}
function drawBalls() {
  if (!BALL) return;
  const pr = WD.props['paper-ball'], [ax, ay, aw, ah, aid] = pr.tile, atlas = atlases[aid || 0], b = pr.body, c = pr.crop; if (!atlas) return;
  if (oldBall && S.simT - oldBall.gone >= BALL_FADE_MS) oldBall = null;
  const r = ballR(), s = 2 * r / (b[2] - b[0]), cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  ctx.save(); ctx.shadowColor = 'rgba(92,60,30,0.45)'; ctx.shadowBlur = 1.5 * V.dpr; ctx.shadowOffsetY = 0.8 * V.dpr;
  for (const B of [oldBall, ball]) {
    if (!B) continue;
    const L = seg(B.seg), a = B.gone != null ? clamp(1 - (S.simT - B.gone) / BALL_FADE_MS, 0, 1) : clamp((S.simT - B.born) / BALL_FADE_MS, 0, 1);
    if (!L || a <= 0) continue;
    if (B.h > 0.5) {   // up in the air: a soft shadow on the floor under it, fainter the higher it is
      const lift = clamp(B.h / (2 * S.size), 0, 1); ctx.save(); ctx.shadowColor = 'transparent';
      ctx.globalAlpha = a; ctx.fillStyle = `rgba(110,74,44,${(0.16 * (1 - lift) + 0.03).toFixed(3)})`;
      ctx.beginPath(); ctx.ellipse(B.x, L.y, r * (0.9 + 0.5 * lift), Math.max(1.2, 0.22 * r), 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    ctx.globalAlpha = a; ctx.save(); ctx.translate(B.x, L.y - (B.h || 0) - (b[3] - cy) * s); ctx.rotate(B.rot);
    ctx.drawImage(atlas, ax, ay, aw, ah, (c[0] - cx) * s, (c[1] - cy) * s, aw * s, ah * s); ctx.restore();
  }
  ctx.restore(); ctx.globalAlpha = 1;
}
// its near edge in canvas px out from him on the side he faces, when it lies within the bat's reach (else null)
function ballReach() {
  if (!ball || ball.v || ball.air || ball.held || ball.ceil || ball.seg !== cat.seg) return null;
  const c = C['ball-bat'], near = (ball.x - cat.fx) * cat.facing / V.k - BALL_D / 2;
  return near >= c.pawX[0] - REFX - BALL_D / 2 && near <= c.pawX[c.batContactFrame] - REFX - BALL_INSET ? near : null;
}
function startBat() {
  const I = S.idle, c = C['ball-bat'];
  if (ballReach() == null) {
    const x = cat.fx + cat.facing * (c.pawX[c.batContactFrame] - REFX - BALL_INSET + BALL_D / 2) * V.k;
    if (!ballFits(x)) { I.ball = false; return false; }
    placeBall(x, S.simT);
  }
  I.balled = true;
  cat.play = { mode: 'ball', phase: 'bat', wiggles: drnd() < WIGGLE_NONE ? 0 : 1, w: 0, hit: false };
  S.plays.push({ mode: 'ball', spot: I.spot.key, facing: cat.facing, t: Math.round(S.simT), ball: Math.round(ball.x) }); if (S.plays.length > 100) S.plays.shift();
  return startExtra('ball-bat');
}
// each frame of the bat he steps forward: when the paw reaches the ball's near edge, it rolls away the way he faces
function batContact() {
  const P = cat.play, c = C['ball-bat'], i = cat.i; if (!P || P.mode !== 'ball' || P.hit || !ball || ball.v) return;
  const near = (ball.x - cat.fx) * cat.facing / V.k - BALL_D / 2;
  if (i > c.noticeFrame && (c.pawX[i] - REFX >= near + BALL_INSET || i >= c.batContactFrame)) { P.hit = i; rollBall(cat.facing, (BALL_ROLL[0] + (BALL_ROLL[1] - BALL_ROLL[0]) * drnd()) * SS_W * V.k); }
}
function playBack(name) { const L = C[name].frames.length - 1; play(name, L); cat.back = true; }
// the pounce: from his anchor now to where the paw tip comes down at pawX (page px), within his reach
function pounceReach(stretch = 1) { const c = C['ball-pounce'], minT = (c.tip[c.plant] - c.tip[c.pinLandingFrame]) * V.k; return [minT, minT + c.width * V.k * stretch]; }
function startPounce(pawX, stretch = 1) {
  const c = C['ball-pounce'], f = cat.facing, tp = c.tip[c.pinLandingFrame], L = seg(cat.seg), [minT, maxT] = pounceReach(stretch);
  const T = clamp((pawX - f * (tp - REFX) * V.k - cat.fx) * f, minT, maxT);
  let x38 = cat.fx + f * T; if (L) x38 = clamp(x38, L.x0 - 0.3 * S.size, L.x1 + 0.3 * S.size);
  cat.pounce = { phase: 'pre', seg: cat.seg, x38, xp: x38 - f * (c.tip[c.plant] - tp) * V.k, H: POUNCE_H * S.size * HR };
  S.pounces.push({ mode: cat.play && cat.play.mode, t: Math.round(S.simT), from: Math.round(cat.fx), to: Math.round(x38), pawAt: Math.round(x38 + f * (tp - REFX) * V.k), want: Math.round(pawX), travel: Math.round(T) });
  if (S.pounces.length > 100) S.pounces.shift();
  play('ball-pounce');
}
function pounceBeat() {   // each displayed frame of ball-pounce: in place, in the air, then the paws planted
  const P = cat.pounce, c = C['ball-pounce'], i = cat.i;
  if (P.phase === 'pre' && i >= c.takeoffFrame) {
    const ms = frameMs(); P.x0 = cat.fx; P.y0 = cat.fy; P.t0 = S.simT - cat.acc; P.durY = (c.touch - c.takeoffFrame) * ms; P.durX = (c.plant - c.takeoffFrame) * ms; P.phase = 'air'; cat.seg = null;
  }
  if (P.phase === 'air' && i >= c.touch) { P.phase = 'touched'; cat.seg = P.seg; const L = seg(P.seg); if (L) cat.fy = L.y; }   // paws on the floor, still skidding on
  if (P.phase === 'touched' && i >= c.plant) P.phase = 'planted';
  if (P.phase === 'planted') cat.fx = P.x38 - cat.facing * (c.tip[Math.min(i, c.pinLandingFrame)] - c.tip[c.pinLandingFrame]) * V.k;
  if (cat.play && cat.play.mode === 'plane') planeBeat();
}
function updatePounce() {
  const P = cat.pounce, t = S.simT - P.t0, ux = clamp(t / P.durX, 0, 1), uy = clamp(t / P.durY, 0, 1);
  cat.fx = P.x0 + (P.xp - P.x0) * ux; if (P.phase === 'air') cat.fy = P.y0 - 4 * P.H * uy * (1 - uy);
}
// where the paw tip comes down for the ball: BALL_PIN of its width past its centre
const ballPawX = (x = ball.x) => x + cat.facing * BALL_PIN * BALL_D * V.k;
// where a rolling ball comes to rest (updateBall's friction and the edges it stops at), so he sets off while it still rolls
function ballRestX() {
  if (!ball.v || !ball.a) return ball.x;
  const r = ballR(), b = boxGeom(); let lo = r + 2, hi = V.W - r - 2;
  if (b && ball.x <= b.x0) hi = Math.min(hi, b.x0 - r); else if (b && ball.x >= b.x1) lo = Math.max(lo, b.x1 + r);
  const x = ball.x + ball.dir * ball.v * ball.v / (2 * ball.a);
  return ball.x < lo || ball.x > hi ? x : clamp(x, lo, hi);   // one rolling in from past an edge stops where it was sent
}
// the paw target of a lure swipe at x when it is within his pounce reach the way he would face it, else null
function lureReach(x) {
  const c = C['ball-pounce'], f = Math.sign(x - cat.fx) || cat.facing, tp = (c.tip[c.pinLandingFrame] - REFX) * V.k, [minT, maxT] = pounceReach();
  const T = (x - cat.fx) * f - tp; return T >= minT - 0.25 * S.size && T <= maxT ? x : null;
}
function lureSwipe(x, y, vx, vy) {
  if (!BALL || S.goal.kind !== 'idle' || Math.abs(vx) < 1.5 * Math.abs(vy)) return;
  const r = catRect(), h = S.size * HR, L = seg('floorL');
  if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return;   // over him: a stroke, not a lure
  if (!L || y > L.y + 4 || Math.hypot(x - (r.x + r.w / 2), y - (r.y + r.h / 2)) > LURE_NEAR * h) return;
  const P = cat.play;
  if (P && P.mode === 'lure') {
    if (!P.pounced && (P.ready || S.simT - P.t <= LURE_AGAIN) && lureReach(x) != null) { P.go = true; P.x = x; }
    P.t = S.simT; P.lx = x; return;
  }
  if (P || cat.react || cat.wantReact || cat.seg !== 'floorL' || !settled()) return;
  const hub = reactHub(); if (hub !== 'FS' && hub !== 'SS') return;
  cat.play = { mode: 'lure', phase: 'start', kick: true, t: S.simT, x, lx: x };
  S.plays.push({ mode: 'lure', t: Math.round(S.simT), x: Math.round(x) }); if (S.plays.length > 100) S.plays.shift();
}
// ---------------------------------------------------------------- the paper plane (逗宪宪; 奶盖's art 12-15)
// You throw it from the menu: it glides in from the screen's edge behind him, passes over his head and touches down within
// one leap in front of him, nose away from him, and slides a little before it stops. He is up at once and after it while
// it is still in the air (Landy 12-15: 「纸飞机在天上的时候，猫就会扑」; it used to land first, and he stood and watched,
// which played just like the ball): faces it, walks closer if he must, crouches, and times his leap from its glide so his
// paws come down on it as it touches down. While he is not down and ready yet it floats a little longer on its last glide.
// The catch (小星星 and 宪宪 12-15): from the pounce's plant frame his paw tip is down; the first time it lies within the
// plane's span (the plane down, or a breath from touching down) the plane stops where it is (it is never pulled to the
// paw); at pinLandingFrame it becomes the caught one, crumpled under his paw. Now and then he springs too early and does
// not lead it enough: it sails on past his paws, a miss, and he goes after it once more on the floor. The paw tip comes
// down PLANE_PIN of its length from the tail, so the bent nose shows ahead of the paw (奶盖). It stays where he caught it,
// like the ball, until the next one. The Host's scene has no field for it yet, so it is not kept across a restart. The art
// faces right (nose right) and is mirrored for a plane flying left; the three share the landed one's scale and floor line
// (奶盖 drew them on one canvas). Now and then (PLANE_HIGH, when the skin has 奶盖's leap-catch) it is a high pass instead: it
// comes at him at the height of his paws and he springs up to clap it out of the air (planHigh, leapBeat below).
const PLANE = !!(BALL && WD.props['plane-glide'] && WD.props['plane-landed'] && WD.props['plane-caught']);
// PLANE_L: its length in canvas px (about his sheet's width, 152, folded from it); PLANE_GIFT: where it touches down, his
// heights in front of him (within one leap of him, which PLANE_REACH stretches a little for a flying target); PLANE_SLIDE: how
// far it slides on the floor, his heights; PLANE_TOP: how far its centre passes over the top of his frame, his heights
// (about half its own height: it skims his ears); PLANE_SPEED: its glide, his heights a second; PLANE_SETTLE_MS: the glide
// becoming the landed one as it touches down
const PLANE_L = 165, PLANE_GIFT = [1.9, 2.35], PLANE_SLIDE = [0.3, 0.55], PLANE_TOP = 0.15, PLANE_SPEED = 3, PLANE_PIN = 0.55;
// in the air (Landy 12-15: 「纸飞机在天上的时候，猫就会扑」): he leaps while it still glides and his paws come down on it as
// it touches down. PLANE_FLY_MS: the flight's bounds; while he is not down and ready yet it floats on its last glide at
// PLANE_FLOAT of its pace, for PLANE_FLOAT_MAX at most; his leap at it may reach PLANE_REACH of a pounce at the ball
const PLANE_FLY_MS = [2600, 3600], PLANE_FLOAT = 0.6, PLANE_FLOAT_MAX = 1200, PLANE_REACH = 1.25, PLANE_PIN_H = 0.15;
// now and then too eager: he springs PLANE_EAGER_MS early, it sails on over his paws, and he goes after it on the floor
const PLANE_EAGER = 0.18, PLANE_EAGER_MS = [150, 260];
const PLANE_FADE_MS = 800, PLANE_SETTLE_MS = 140;
// { x: its centre along the floor (page px), h: its height over the floor line, nd: where its nose points, phase: 'fly' |
// 'slide' | 'rest' | 'caught', rest: where it will stop, fly: the flight, v / a: the slide, pitch, landedAt, gone }
let plane = null, oldPlane = null;
const planeLen = () => PLANE_L * V.k;
const bez = (F, u) => { const v = 1 - u, a = v * v * v, b = 3 * v * v * u, c = 3 * v * u * u, d = u * u * u; return [a * F.p[0][0] + b * F.p[1][0] + c * F.p[2][0] + d * F.p[3][0], (a * F.p[0][1] + b * F.p[1][1] + c * F.p[2][1] + d * F.p[3][1]) * F.hA]; };
const bezD = (F, u) => { const v = 1 - u, a = 3 * v * v, b = 6 * v * u, c = 3 * u * u, p = F.p; return [a * (p[1][0] - p[0][0]) + b * (p[2][0] - p[1][0]) + c * (p[3][0] - p[2][0]), (a * (p[1][1] - p[0][1]) + b * (p[2][1] - p[1][1]) + c * (p[3][1] - p[2][1])) * F.hA]; };
// a flight drawn through points (the high pass): F.pts [x, height], F.cum their share of its length
function pathFlight(pts) {
  const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const len = cum[cum.length - 1] || 1; return { pts, cum: cum.map(c => c / len), len, end: pts[pts.length - 1] };
}
function flightAt(F, u) {
  if (!F.pts) return bez(F, u);
  const c = F.cum; let lo = 0, hi = c.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c[m] <= u) lo = m; else hi = m; }
  const w = c[hi] > c[lo] ? clamp((u - c[lo]) / (c[hi] - c[lo]), 0, 1) : 0, a = F.pts[lo], b = F.pts[hi];
  return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
}
function flightD(F, u) {
  if (!F.pts) return bezD(F, u);
  const p = flightAt(F, Math.max(0, u - 0.004)), q = flightAt(F, Math.min(1, u + 0.004)); return [q[0] - p[0], q[1] - p[1]];
}
const flightEase = t => t * (1.25 - 0.25 * t);   // it slows a little coming in
const flightT = u => (1.25 - Math.sqrt(Math.max(0, 1.5625 - u))) / 0.5;   // the progress at which it is u along
// the u at which a drawn flight is over x (its x runs one way along it), or null when x is not under it
function flightUAtX(F, x) {
  if (!F || !F.pts) return null;
  const a = F.pts[0][0], z = F.end[0], s = Math.sign(z - a) || 1; if ((x - a) * s < 0 || (x - z) * s > 0) return null;
  let lo = 0, hi = 1; for (let k = 0; k < 28; k++) { const m = (lo + hi) / 2; if ((flightAt(F, m)[0] - x) * s < 0) lo = m; else hi = m; }
  return (lo + hi) / 2;
}
// half the plane's own height (its h is its underside over the floor)
const planeHalfH = () => { const r = WD.props['plane-landed'].body; return planeLen() * (r[3] - r[1]) / (r[2] - r[0]) / 2; };
// where it may lie on the floor, its centre at x: on screen, clear of the box
function planeFits(x0, x1 = x0) {
  const h = planeLen() / 2, lo = Math.min(x0, x1) - h, hi = Math.max(x0, x1) + h, b = boxGeom();
  return lo >= 2 && hi <= V.W - 2 && !(b && hi > b.x0 && lo < b.x1);
}
// the flight from the screen's edge behind him (nose nd) down to x1: a cubic Bezier in (x, height), level where it starts,
// still high just past him, level as it touches down (it flares onto the floor); its height scaled so its centre passes
// PLANE_TOP over the top of his frame and it clears the box, as far as the work area allows. Returns null when the box is
// in its way all the same
function planFlight(nd, x1) {
  const L = seg('floorL'), h = planeLen() / 2, xs = nd > 0 ? -h - 4 : V.W + h + 4, r = catRect();
  const front = nd > 0 ? r.x + r.w : r.x, x2 = x1 - nd * 0.7 * S.size;
  const xc = (front - x2) * nd < 0 ? front : x2 - nd * 0.2 * S.size;
  const F = { p: [[xs, 1], [xc, 1], [x2, 0], [x1, 0]], hA: 1 };
  const b = boxGeom(), N = 64, pts = [];
  for (let i = 0; i <= N; i++) pts.push(bez(F, i / N));
  let need = 0;
  for (const [x, y] of pts) {
    if (x >= r.x && x <= r.x + r.w) need = Math.max(need, (L.y - r.y + PLANE_TOP * S.size) / Math.max(0.02, y));
    if (b && x >= b.x0 - h && x <= b.x1 + h && y > 0.02) need = Math.max(need, (b.h + 0.15 * S.size) / y);
  }
  need = Math.max(need, L.y - r.y + PLANE_TOP * S.size);
  F.hA = Math.min(need, L.y - 0.3 * S.size);
  if (b) for (const [x, y] of pts) if (x >= b.x0 - h && x <= b.x1 + h && y * F.hA < b.h) return null;
  let len = 0; for (let i = 1; i <= N; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], (pts[i][1] - pts[i - 1][1]) * F.hA);
  F.dur = clamp(len / (PLANE_SPEED * S.size) * 1000, PLANE_FLY_MS[0], PLANE_FLY_MS[1]); F.t0 = S.simT; F.prog = 0; F.floated = 0; F.end = [x1, 0];
  return F;
}
// ---- the high pass (奶盖's leap-catch, 12-15): it comes at him from the screen's edge he faces (or the other: he turns to
// it) at the height of his clapped paws; he crouches facing it and springs straight up to clap it out of the air at
// clapFrame, brings it down in his paws and pins it at pinLandingFrame. Missed (too eager, or not ready), it sails on over
// him and comes down behind him, and he goes after it on the floor. PLANE_HIGH: how often a thrown plane comes this way;
// PLANE_HIGH_SPEED its glide (his heights a second); PLANE_HIGH_LAND how far behind him it comes down; PLANE_HIGH_SEE the
// least he sees it coming from (his heights, the edge to his paws); PLANE_CLAP_TOL how near his paws it must be (its
// lengths along, his heights up and down)
const LEAP = !!(PLANE && C['leap-catch'] && C['leap-catch'].clap && C['leap-catch'].clapFrame != null && C['leap-catch'].pinLandingFrame != null);
const PLANE_HIGH = 0.6, PLANE_HIGH_SPEED = 2.2, PLANE_HIGH_LAND = 1.9, PLANE_HIGH_SEE = 3.2, PLANE_CLAP_TOL = [0.5, 0.35];
// it reaches his paws PLANE_HIGH_LEAD ms after it is thrown at the least (getting up from sitting and crouching takes him
// about that long; a short way in, it glides slower); while he gets up, round to it and down into his crouch, it floats at
// PLANE_HIGH_FLOAT of its pace for PLANE_HIGH_FLOAT_MAX at most, easing in and out of it over about PLANE_PACE_MS; down and
// ready later than PLANE_HIGH_LATE ms past his moment, he does not leap at it (it is over him already) but goes after it
const PLANE_HIGH_LEAD = 1700, PLANE_HIGH_FLOAT = 0.5, PLANE_HIGH_FLOAT_MAX = 1600, PLANE_HIGH_LATE = 100, PLANE_PACE_MS = 250;
// PLANE_GRIP: where his paws hold it, its lengths from the tail (near the nose: it comes at him nose first, and the rest of
// it stays out in front of his face); its nose keeps pointing at him, caught too (no turning round in his paws: 泡泡 12-15).
// LEAP_FALL_X: from the clap down to the pin he plays quicker (泡泡 12-15: the hang after the clap read as frozen)
const PLANE_GRIP = 0.8, LEAP_FALL_X = 1.35, CAUGHT_FADE_MS = 120, MISSED_UP = 0.5;
const leapC = () => C['leap-catch'];
const leapDx = upto => { const c = leapC(); let d = 0; if (c.dx) for (let i = 1; i <= upto; i++) d += c.dx[i] || 0; return d; };
/** his paws in frame i of the leap (clapFrame to pinLandingFrame): [canvas px ahead of where he sprang, canvas px down] */
function leapPaw(i) {
  const c = leapC(), p = c.paws && c.paws[i];
  const at = p || (i >= c.pinLandingFrame && c.tip ? [c.tip[c.pinLandingFrame], GROUND] : c.clap);
  return [at[0] - REFX + leapDx(i), at[1]];
}
/** where the plane's centre is when his paws hold it in frame i, springing from x facing f: [x, its underside's height] */
function heldAt(i, x = cat.fx, f = cat.facing) {
  const [ax, ay] = leapPaw(i), k = V.k;
  return [x + f * (ax * k + (PLANE_GRIP - 0.5) * planeLen()), Math.max(0, (GROUND - ay) * k - planeHalfH())];
}
/** where it must be when his paws clap at clapFrame, springing from x facing f */
const clapPoint = (x = cat.fx, f = cat.facing) => heldAt(leapC().clapFrame, x, f);
const clapMs = () => { const c = leapC(); return c.clapFrame * 1000 / c.fps / c.speed; };
function planHigh(s) {
  const L = seg('floorL'), half = planeLen() / 2, size = S.size, b = boxGeom();
  const [xc, hc] = clapPoint(cat.fx, s), xs = s > 0 ? V.W + half + 4 : -half - 4, xl = cat.fx - s * PLANE_HIGH_LAND * size;
  if ((xs - xc) * s < PLANE_HIGH_SEE * size || !L) return null;
  const h0 = Math.min(hc + 0.6 * size, L.y - 0.3 * size), N = 48, pts = [];
  for (let i = 0; i <= N; i++) { const u = i / N; pts.push([xs + (xc - xs) * u, h0 + (hc - h0) * u * u * (3 - 2 * u)]); }   // down to his paws' height, level there
  for (let i = 1; i <= N; i++) { const u = i / N; pts.push([xc + (xl - xc) * u, hc * (1 - u * u)]); }   // on over him, down behind him
  if (b && pts.some(([x, h]) => x >= b.x0 - half && x <= b.x1 + half && h < b.h + 0.1 * size)) return null;
  const F = pathFlight(pts); F.high = true; F.clapU = F.cum[N]; F.clapT = flightT(F.clapU); F.clap = [xc, hc];
  F.dur = Math.max(clamp(F.len / (PLANE_HIGH_SPEED * size) * 1000, PLANE_FLY_MS[0], 4400), PLANE_HIGH_LEAD / F.clapT); F.t0 = S.simT; F.prog = 0; F.floated = 0;
  return F;
}
// the leap at a high pass: from the crouch straight up; leapBeat each frame of it
function startLeap() {
  cat.leap = { x0: cat.fx, play: cat.play };
  S.pounces.push({ mode: 'plane', leap: true, t: Math.round(S.simT), from: Math.round(cat.fx) }); if (S.pounces.length > 100) S.pounces.shift();
  play('leap-catch');
}
// at clapFrame his paws close on it if it is there (PLANE_CLAP_TOL); held, it goes where his paws go each frame (heldAt), down
// to where they pin it at pinLandingFrame, and there it is the caught one, still nose to him. Not there: it flies on, a miss
function leapBeat() {
  const L = cat.leap, P = cat.play, Q = plane, c = leapC(), i = cat.i, f = cat.facing;
  if (!P || P !== L.play || !Q || P.result) return;
  if (!L.clapped && i >= c.clapFrame) {
    L.clapped = true;
    const [px, ph] = heldAt(c.clapFrame, L.x0, f);
    if (Q.phase === 'fly' && Math.abs(Q.x - px) <= PLANE_CLAP_TOL[0] * planeLen() && Math.abs(Q.h - ph) <= PLANE_CLAP_TOL[1] * S.size) {
      L.held = { dx: Q.x - px, dh: Q.h - ph, pitch: Q.pitch || 0 }; Object.assign(Q, { phase: 'held', fly: null, v: 0 });
    }
    L.paw = Math.round(px); L.at = Math.round(Q.x);
  }
  if (L.held && Q.phase === 'held') holdPlane();
  if (i >= c.pinLandingFrame) {
    P.result = L.held ? 'caught' : 'missed';
    if (L.held) Object.assign(Q, { phase: 'caught', h: 0, pitch: 0, caughtAt: S.simT, fromHeld: S.simT, landedAt: S.simT, rest: Q.x });
    S.catches.push({ t: Math.round(S.simT), result: P.result, air: true, high: true, paw: L.paw, plane: L.at, fromTail: null });
    if (S.catches.length > 100) S.catches.shift();
  }
}
// in his paws: where they are this frame (the little offset of the clap gone in a few)
function holdPlane() {
  const L = cat.leap, Q = plane, c = leapC(), i = cat.i;
  const [x, h] = heldAt(Math.min(i, c.pinLandingFrame), L.x0, cat.facing), keep = clamp(1 - (i - c.clapFrame) / 4, 0, 1);
  Q.x = x + L.held.dx * keep; Q.h = Math.max(0, h + L.held.dh * keep); Q.pitch = L.held.pitch * keep;
}
function givePlane() {
  if (!PLANE || !ready() || !started) return false;
  measure();
  const g = PLANE_GIFT[0] + (PLANE_GIFT[1] - PLANE_GIFT[0]) * drnd(), sl = (PLANE_SLIDE[0] + (PLANE_SLIDE[1] - PLANE_SLIDE[0]) * drnd()) * S.size;
  const hp = S.planeHigh != null ? S.planeHigh : PLANE_HIGH;   // S.planeHigh: a test's own share of high passes
  const high = LEAP && !reduced() && cat.seg === 'floorL' && !cat.wall && (hp >= 1 || (hp > 0 && drnd() < hp));
  if (high) for (const s of [cat.facing, -cat.facing]) {   // at him from the front, or from behind (he turns to it)
    const F = planHigh(s); if (!F) continue;
    const nd = -s, rest = F.end[0] + nd * sl; if (!planeFits(F.end[0], rest)) continue;
    if (plane) oldPlane = { ...plane, v: 0, gone: S.simT };
    const v1 = clamp(2.2 * S.size, 0.9 * S.size, 3 * S.size);
    plane = { x: F.pts[0][0], h: F.pts[0][1], nd, phase: 'fly', rest, fly: F, v: 0, a: v1 * v1 / (2 * sl), v1, pitch: 0, landedAt: 0 };
    gift = { kind: 'plane', t: S.simT };
    if (cat.play) cat.play.end = true;
    S.plays.push({ mode: 'plane', high: true, gift: true, t: Math.round(S.simT), from: Math.round(F.pts[0][0]), rest: Math.round(rest), nd }); if (S.plays.length > 100) S.plays.shift();
    return true;
  }
  // nose the way he faces (it comes from behind him); no room there (the screen's edge, the box): a little further or
  // nearer, then the other way
  for (const [nd, dg] of [[1, 0], [1, 0.9], [1, -0.7], [1, 1.8], [-1, 0], [-1, 0.9], [-1, -0.7], [-1, 1.8]].map(([n, d]) => [n * cat.facing, d])) {
    const x1 = cat.fx + nd * (g + dg) * S.size, rest = x1 + nd * sl;   // it touches down within one leap of him
    if (!planeFits(x1, rest)) continue;
    if (plane) oldPlane = { ...plane, v: 0, gone: S.simT };
    if (reduced()) { plane = { x: rest, h: 0, nd, phase: 'rest', rest, pitch: 0, landedAt: -1e9 }; return true; }
    const F = planFlight(nd, x1); if (!F) { oldPlane = null; continue; }
    // its speed as it touches down, then the slide's friction to stop at rest (a paper plane skids a short way)
    const v1 = clamp(3 * 0.8 * S.size * 0.75 / (F.dur / 1000), 0.9 * S.size, 3 * S.size);
    plane = { x: F.p[0][0], h: F.hA, nd, phase: 'fly', rest, fly: F, v: 0, a: v1 * v1 / (2 * sl), v1, pitch: 0, landedAt: 0 };
    gift = { kind: 'plane', t: S.simT };
    if (cat.play) cat.play.end = true;
    S.plays.push({ mode: 'plane', gift: true, t: Math.round(S.simT), from: Math.round(F.p[0][0]), rest: Math.round(rest), nd }); if (S.plays.length > 100) S.plays.shift();
    return true;
  }
  return false;
}
function updatePlane(dt) {
  if (oldPlane && S.simT - oldPlane.gone >= PLANE_FADE_MS) oldPlane = null;
  const Q = plane; if (!Q) return;
  if (Q.phase === 'fly') {
    const F = Q.fly, slow = (F.high ? F.prog < F.clapT - 0.02 : F.prog > 0.5) && F.floated < (F.high ? PLANE_HIGH_FLOAT_MAX : PLANE_FLOAT_MAX) && planeAwaited();
    let pace = slow ? (F.high ? PLANE_HIGH_FLOAT : PLANE_FLOAT) : 1;
    if (F.high) { F.pace = F.pace == null ? 1 : F.pace + (pace - F.pace) * Math.min(1, dt / PLANE_PACE_MS); pace = F.pace; }   // no lurch
    F.floated += dt * (1 - pace);
    F.prog = Math.min(1, F.prog + dt / F.dur * pace);
    const t = F.prog, u = flightEase(t);
    const p = flightAt(F, u), d = flightD(F, u);
    Q.x = p[0]; Q.h = Math.max(0, p[1]); Q.pitch = clamp(Math.atan2(-d[1], Math.abs(d[0])) * 0.8, -0.35, 0.6);
    if (t >= 1) Object.assign(Q, { phase: 'slide', h: 0, pitch: 0, landedAt: S.simT, v: Q.v1, fly: null });
    return;
  }
  if (Q.phase !== 'slide') return;
  const t = dt / 1000, step = Math.max(0, Q.v * t - Q.a * t * t / 2), half = planeLen() / 2, b = boxGeom();
  Q.v = Math.max(0, Q.v - Q.a * t);
  let nx = Q.x + Q.nd * step, lo = half + 2, hi = V.W - half - 2;   // it skids up to the screen's edge or the box's side
  if (b && Q.x <= b.x0) hi = Math.min(hi, b.x0 - half); else if (b && Q.x >= b.x1) lo = Math.max(lo, b.x1 + half);
  if (nx < lo || nx > hi) { nx = clamp(nx, lo, hi); Q.v = 0; }
  Q.x = nx; if (!Q.v) { Q.phase = 'rest'; Q.rest = Q.x; }
}
// where his paw tip comes down on it: PLANE_PIN of its length from the tail
const planePawX = (x = plane.x) => x - plane.nd * planeLen() / 2 + plane.nd * PLANE_PIN * planeLen();
// he is after it and not down and ready for it yet: it floats a little longer on its last glide
function planeAwaited() {
  if (gift && gift.kind === 'plane') return true;   // thrown, he is not free yet
  const P = cat.play; if (!P || P.mode !== 'plane' || P.end || cat.pounce || cat.leap) return false;
  return P.high ? cat.clip !== 'hub-CROUCH' : P.phase !== 'crouch';   // the high pass: till he is down in his crouch
}
// where it will be ms from now, at its full pace: { x, h, landed }
function planeAhead(ms) {
  const Q = plane;
  if (Q.phase === 'fly') {
    const F = Q.fly, left = (1 - F.prog) * F.dur;
    if (ms < left) { const t = F.prog + ms / F.dur, p = flightAt(F, flightEase(t)); return { x: p[0], h: Math.max(0, p[1]), landed: false }; }
    return slideAhead(F.end[0], Q.v1, ms - left);
  }
  if (Q.phase === 'slide') return slideAhead(Q.x, Q.v, ms);
  return { x: Q.x, h: 0, landed: true };
}
function slideAhead(x, v, ms) {
  const Q = plane, t = Math.min(ms / 1000, v / Q.a), half = planeLen() / 2, b = boxGeom();
  let lo = half + 2, hi = V.W - half - 2; if (b && x <= b.x0) hi = Math.min(hi, b.x0 - half); else if (b && x >= b.x1) lo = Math.max(lo, b.x1 + half);
  return { x: clamp(x + Q.nd * (v * t - Q.a * t * t / 2), lo, hi), h: 0, landed: true };
}
/** ms from the pounce's start to its plant frame (its paws down), at the clip's own pace */
const plantMs = () => { const c = C['ball-pounce']; return c.plant * 1000 / c.fps / c.speed; };
/** where his paw should come down on it: where it touches down (or will lie, when it is already down) */
function planeAim() {
  const Q = plane; if (!Q) return null;
  if (Q.phase === 'fly') return planePawX(Q.fly.end[0]);
  if (Q.phase === 'slide') return planePawX(slideAhead(Q.x, Q.v, 1e9).x);
  return planePawX();
}
// each displayed frame of the pounce at the plane (pounceBeat): the paw tip is down from plant on (the pounce keeps it in
// one place); the first time the plane lies under it, it stops; at pinLandingFrame it is caught, or it got away
function planeBeat() {
  const P = cat.play, c = C['ball-pounce'], i = cat.i, Q = plane;
  if (!P || P.mode !== 'plane' || !Q || !cat.pounce || i < c.plant || P.result) return;
  const paw = cat.pounce.x38 + cat.facing * (c.tip[c.pinLandingFrame] - REFX) * V.k;
  const low = Q.phase !== 'fly' || Q.h <= PLANE_PIN_H * S.size;   // down, or a breath from touching down: his paws bring it down
  if (!P.pinned && low && Math.abs(paw - Q.x) <= planeLen() / 2) {
    P.pinned = true; if (Q.phase === 'fly') Object.assign(Q, { h: 0, pitch: 0, landedAt: S.simT, fly: null });
    Q.v = 0; Q.phase = 'rest'; Q.rest = Q.x;
  }
  if (i >= c.pinLandingFrame) {
    P.result = P.pinned ? 'caught' : 'missed';
    if (P.pinned) { Q.phase = 'caught'; Q.caughtAt = S.simT; }
    S.catches.push({ t: Math.round(S.simT), result: P.result, air: !!P.air, paw: Math.round(paw), plane: Math.round(Q.x), fromTail: +(((paw - (Q.x - Q.nd * planeLen() / 2)) * Q.nd) / planeLen()).toFixed(2) });
    if (S.catches.length > 100) S.catches.shift();
  }
}
// floor: its shadow (every plane's, the flying one's too, so it falls under him) and the ones on the floor, under him;
// air: the one in flight, over him
function drawPlanes(air) {
  if (!PLANE) return;
  const L = seg('floorL'); if (!L) return;
  const ref = WD.props['plane-landed'].body, s = planeLen() / (ref[2] - ref[0]), cx = (ref[0] + ref[2]) / 2, cy = (ref[1] + ref[3]) / 2;
  const sprite = (Q, name, alpha) => {
    const pr = WD.props[name], [ax, ay, aw, ah, aid] = pr.tile, atlas = atlases[aid || 0], c = pr.crop; if (!atlas || alpha <= 0) return;
    ctx.save(); ctx.globalAlpha = alpha; ctx.translate(Q.x, L.y - Q.h - (ref[3] - cy) * s); ctx.scale(Q.nd, 1); ctx.rotate(Q.pitch || 0);
    ctx.drawImage(atlas, ax, ay, aw, ah, (c[0] - cx) * s, (c[1] - cy) * s, aw * s, ah * s); ctx.restore();
  };
  for (const Q of [oldPlane, plane]) {
    if (!Q) continue;
    const a = Q.gone != null ? clamp(1 - (S.simT - Q.gone) / PLANE_FADE_MS, 0, 1) : 1; if (a <= 0) continue;
    const flying = Q.phase === 'fly' || Q.phase === 'held';   // in the air, or in his paws: over him
    if (!air) {   // a soft shadow on the floor: fainter and wider the higher it flies
      const lift = clamp(Q.h / (2 * S.size), 0, 1);
      ctx.globalAlpha = a; ctx.fillStyle = `rgba(110,74,44,${(0.15 * (1 - lift) + 0.03).toFixed(3)})`;
      ctx.beginPath(); ctx.ellipse(Q.x, L.y, planeLen() * (0.4 + 0.25 * lift), Math.max(1.2, 0.03 * S.size), 0, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
    }
    if (flying !== air) continue;
    if (flying) sprite(Q, 'plane-glide', a);
    else if (Q.phase === 'caught') {   // just down from his paws (the high catch): the glide's look fades into the caught one
      const u = Q.fromHeld != null ? clamp((S.simT - Q.fromHeld) / CAUGHT_FADE_MS, 0, 1) : 1;
      if (u < 1) sprite(Q, 'plane-glide', a * (1 - u));
      sprite(Q, 'plane-caught', a * u);
    }
    else { const u = clamp((S.simT - Q.landedAt) / PLANE_SETTLE_MS, 0, 1); if (u < 1) sprite(Q, 'plane-glide', a * (1 - u)); sprite(Q, 'plane-landed', a * u); }
  }
  ctx.globalAlpha = 1;
}
// the x he goes after in a chase (the ball, the plane once it is down), or null
function chaseX(P) {
  if (P.mode === 'ball') { const x = ballLandX(); return x == null ? null : ballPawX(x); }
  if (P.mode === 'plane') return plane && plane.phase !== 'caught' ? planeAim() : null;
  return P.x;
}

// the play's brain: called by decide() while a play is on
function playDecide(hub, from) {
  const P = cat.play;
  if (cat.goalVer !== S.goalVer || P.end) {   // leaving: out of the crouch standing up, off the pin sitting up first
    if (hub === 'CROUCH') return playBack('ws-to-crouch');
    if (hub === 'PIN') return play('pounce-to-ss');
    cat.play = null; return decide(hub, from);
  }
  if (P.phase === 'start') {   // the lure (or a gift): up from where he sits
    if (P.gift && hub === 'LOAF') return play('loaf-to-ss');   // a gift gets him up from a loaf or a nap too
    if (P.gift && hub === 'NAP') return play('nap-to-ss');
    P.kick = false; P.phase = 'stand';
    if (hub === 'FS') return play('fs-to-ws');
    if (hub === 'SS') return play(UP);
    if (hub !== 'ST') { cat.play = null; return decide(hub, from); }   // standing already: straight on
  }
  if (hub === 'SS' && from === 'pounce-to-ss') {   // sat up by the ball (or where the lure was): he idles here now
    if (P.mode === 'plane' && P.result === 'missed' && P.tries < 1 && plane && plane.phase !== 'caught') {   // it got away: once more
      P.tries++; Object.assign(P, { phase: 'stand', walked: false, result: null, pinned: false, w: 0, aimed: false, air: false, eager: null, high: false }); return play(UP);
    }
    const fl = seg('floorL'); cat.play = null;
    if (S.idle && fl) Object.assign(S.idle, { spot: { key: 'here', seg: 'floorL', off: cat.fx - fl.x0 }, arrived: true });
    return decide(hub, from);
  }
  if (hub === 'SS' && P.mode === 'ball') {   // after the bat: once it has stopped rolling, up and after it
    if (!ball || (!P.hit && !ball.v)) { cat.play = null; return decide(hub, from); }   // left the bat before the paw got there
    if (ball.v) return hold('SS', 120);
    P.phase = 'stand'; return play(UP);
  }
  if (hub === 'ST' && P.mode === 'plane' && P.high) {
    const s = plane ? -plane.nd : 0, F = plane && plane.phase === 'fly' && plane.fly, u = F ? flightUAtX(F, clapPoint(cat.fx, s)[0]) : null;
    if (u != null && flightT(u) > F.prog + 0.04) {
      if (cat.facing !== s && (P.turns || 0) < 4) { P.turns = (P.turns || 0) + 1; return play('ws-turn'); }   // it comes from behind him: round to it
      if (cat.facing === s) { P.phase = 'crouch'; return play('ws-to-crouch'); }
    }
    P.high = false;   // it is past him already: after it on the floor
  }
  if (hub === 'ST') {
    const want = chaseX(P);
    if (want == null) { cat.play = null; return decide(hub, from); }
    const toy = P.mode === 'ball' || P.mode === 'plane';
    const [minT, maxT] = pounceReach(P.mode === 'plane' ? PLANE_REACH : 1), c = C['ball-pounce'], off = (c.tip[c.pinLandingFrame] - REFX) * V.k;
    const D = (want - cat.fx) * cat.facing, near = minT + off, T = D - off;
    // under him, or closer than a pounce reaches either way (it slid under him, he came down from the wall onto it): turning
    // round would leave it just as close (12-15: he turned on the spot for ever). He steps on past it, the way he faces (or,
    // with no room there, the other way), to half a pounce beyond it; then it is behind him and he turns round to face it
    if (toy && D > -near && D < near && (P.room || 0) < 2 && (P.turns || 0) < 4) {
      P.room = (P.room || 0) + 1;
      const L = seg(cat.seg), x = clamp(want + cat.facing * (off + (minT + maxT) / 2), L.x0, L.x1);
      if ((x - want) * cat.facing >= near) { cat.path = [{ type: 'walk', seg: cat.seg, x }]; return startWalk(cat.path[0]); }
      P.turns = (P.turns || 0) + 1; return play('ws-turn');
    }
    if (D < 0.2 * S.size && (P.turns || 0) < 4) { P.turns = (P.turns || 0) + 1; return play('ws-turn'); }   // behind him: face it
    if (T > maxT && !P.walked && toy) {   // beyond one pounce: walk closer, once
      const L = seg(cat.seg), x = clamp(cat.fx + cat.facing * (T - (minT + maxT) / 2), L.x0, L.x1);
      P.walked = true; if (Math.abs(x - cat.fx) > 2) { cat.path = [{ type: 'walk', seg: cat.seg, x }]; return startWalk(cat.path[0]); }
    }
    P.phase = 'crouch'; return play('ws-to-crouch');
  }
  if (hub === 'CROUCH') {
    if (P.mode === 'plane' && P.high) {   // a high pass: low, eyes on it, then up to clap it out of the air
      const F = plane && plane.phase === 'fly' && plane.fly, u = F && cat.facing === -plane.nd ? flightUAtX(F, clapPoint()[0]) : null, t = u == null ? -1 : flightT(u);
      if (F && t > F.prog) {
        if (P.eager == null) P.eager = drnd() < PLANE_EAGER ? rr(PLANE_EAGER_MS[0], PLANE_EAGER_MS[1]) : 0;
        const left = (t - F.prog) * F.dur + (1 - (F.pace == null ? 1 : F.pace)) * PLANE_PACE_MS - clapMs() - P.eager;   // its pace still easing back
        if (left > 20) return hold('CROUCH', Math.min(120, left));
        if (left >= -PLANE_HIGH_LATE - P.eager) { P.phase = 'leap'; P.air = true; return startLeap(); }
      }
      P.high = false; P.eager = null; P.phase = 'stand'; return playBack('ws-to-crouch');   // it got past him: up, and after it
    }
    if (P.mode === 'ball' || P.mode === 'plane') {
      const want = chaseX(P); if (want == null) { P.end = true; return playBack('ws-to-crouch'); }   // it is gone
      if (P.mode === 'ball' && ball && (ball.v || ball.air)) return hold('CROUCH', 100);   // low, eyes on it, till it stops
      if (P.mode === 'plane' && plane && plane.phase !== 'rest') {   // still gliding or skidding: he leaps at where it will be
        if (P.eager == null) P.eager = plane.phase === 'fly' && drnd() < PLANE_EAGER ? rr(PLANE_EAGER_MS[0], PLANE_EAGER_MS[1]) : 0;
        const lead = plantMs() + P.eager, left = plane.phase === 'fly' ? (1 - plane.fly.prog) * plane.fly.dur : 0;
        if (left > lead + 20) return hold('CROUCH', Math.min(120, left - lead));   // low, his eyes on it
        // too eager, he does not lead it enough either: his paws come down behind it
        P.phase = 'pounce'; P.air = plane.phase === 'fly'; return startPounce(planePawX(planeAhead(plantMs() * (P.eager ? 0.3 : 1)).x), PLANE_REACH);
      }
      if (!P.aimed) { P.aimed = true; return hold('CROUCH', rr(AIM_MS[0], AIM_MS[1])); }
      if (P.w < P.wiggles) { P.w++; return play('crouch-wait'); } P.phase = 'pounce'; return startPounce(want);
    }
    P.ready = P.ready || S.simT;
    if (P.go) { P.go = false; P.pounced = true; P.phase = 'pounce'; return startPounce(P.x); }
    if (lureDone(P)) { P.end = true; return playBack('ws-to-crouch'); }
    return play('crouch-wait');
  }
  if (hub === 'PIN') return play('pounce-to-ss');
  cat.play = null; return decide(hub, from);
}
function stepCat() {
  const c = clip(), changed = cat.goalVer !== S.goalVer;
  if (cat.fade) return;
  if (c.kind === 'hub') { if (changed || cat.wantReact || kicked() || cat.holdMs !== 1e9) return decide(c.hub, cat.clip); return; }
  if (c.kind === 'idle') {
    if (cat.exitRun) {   // the exit frame is shown (one 2x frame), then the next clip starts
      if (cat.i === cat.exitRun.e) { const h = c.hub; cat.exitRun = null; return decide(h, 'exit'); }
      cat.i += cat.exitRun.dir; return;
    }
    if (changed || cat.wantReact || kicked() || lureGo()) return startExitRun();
  }
  if (cat.draft && cat.clip === 'fs-draft') {   // the draft leaves like an idle loop (startDraftExit)
    if (cat.exitRun) {
      if (cat.i === cat.exitRun.e) { cat.exitRun = null; cat.draft = null; return decide('FS', 'exit'); }
      cat.i += cat.exitRun.dir; if (cat.exitRun.dir > 0) paperFollow(); return;
    }
    if (changed || cat.wantReact || kicked()) return startDraftExit();
  }
  if (cat.xa && cat.clip === cat.xa.name) {   // an extra idle clip leaves like an idle loop (startExtraExit)
    if (cat.exitRun) {
      if (cat.i === cat.exitRun.e) { const h = cat.xa.hub; cat.exitRun = null; cat.xa = null; return decide(h, 'exit'); }
      cat.i += cat.exitRun.dir; return;
    }
    if (changed || cat.wantReact || kicked()) return startExtraExit();
  }
  if (cat.wall) { if (cat.rev) return revStep(); if (cat.clip === 'climb' || cat.clip === 'climb-down') return climbTick(); if (cat.clip === 'shimmy') return shimmyTick(); }
  if (cat.clip === 'walk' && cat.i === WALK_STOP_FROM) {
    const w = cat.walk || (cat.walk = { c: 0, f: 1 });
    if (w.c <= 0 || changed) return play('walk-stop');
    w.c--;
  }
  show();
}
// ---------------------------------------------------------------- your pointer is the hand (Landy 11-18: 「用你的鼠标当那只手」)
// Packs with the batch-2 reactions (奶盖 12-05). The old demo's rules, kept:
//   stroke him with the pointer (back and forth over him, no button), or hold the button down on him, while he sits
//   facing you, sits sideways or naps = petting: he leans
//   into it (fs-pet / ss-pet / nap-pet), the clip's petLoop going back and forth, hearts; let go and he plays it back from
//   the frame he is on to the pose he was in. A short click stays a click (the approval card / the menu).
//   your hand held still near his face while he sits facing you = he leans in and sniffs it (fs-sniff, sniffHold); take
//   it away and he sits back. Press while he sniffs: he sits back, then the petting.
//   new here: a long pet, then the hand goes away = he reaches after it (fs-retain); approved = he shows his paws (fs-paws).
// A reaction starts from the hub frame: in an idle loop he first goes to its nearest exit frame (the interrupt rule).
const PET_CLIP = { FS: 'fs-pet', SS: 'ss-pet', NAP: 'nap-pet' };
const PRESS_MS = 180, LONG_PET_MS = 1200, SNIFF_STILL_MS = 450, SNIFF_LEAVE_MS = 350;
const holdOf = c => c.petLoop || c.sniffHold || c.retainHold || null;
function reactFor(why, hub) {
  const n = why === 'pet' ? PET_CLIP[hub] : why === 'sniff' ? (hub === 'FS' && 'fs-sniff') : why === 'hat' ? (hub === 'FS' && 'fs-hat') : null;
  return n && C[n] ? n : null;
}
// where he is now, if a reaction could start from it (sitting still on a hub or in a hub's idle loop, nothing planned)
function reactHub() {
  if (cat.walk || cat.hop || cat.fade || cat.wall || (cat.path && cat.path.length) || cat.react) return null;
  if (cat.draft && cat.clip === 'fs-draft') return 'FS';   // studying his sheet: your hand works as on the front sit (after an exit)
  if (cat.xa && cat.clip === cat.xa.name) return cat.xa.hub;   // an extra idle clip: as on its hub (after an exit)
  const k = clip().kind; return k === 'idle' || k === 'hub' ? clip().hub : null;
}
function wantReact(why) { if (reactHub() && reactFor(why, reactHub())) cat.wantReact = why; }
function startReact(name, why) {
  cat.react = { name, why, phase: 'in', dir: 1, t0: S.simT, petSince: why === 'pet' ? S.simT : 0, leftAt: 0 };
  if (why === 'pet') cat.act = 'pet';
  play(name);
}
function reactStep() {
  const R = cat.react, c = clip(), H = holdOf(c), last = c.frames.length - 1;
  if (R.why === 'hat') return hatStep();
  if (R.phase === 'out') { if (cat.i > 0) { cat.i--; return; } return finishReact(); }
  if (R.why === 'paws' || R.why === 'retain' || !H) {   // played once, forwards, back on the hub at its end
    if (cat.i >= last) return finishReact();
    cat.i++; if (R.why === 'paws' && H && cat.i >= H[0] && cat.i <= H[1]) heartBeat(R); return;
  }
  if (R.why === 'pet' && !petting()) { R.phase = 'out'; return reactStep(); }   // let go (or the stroking stopped)
  if (R.why === 'sniff') {
    const near = handNearFace() && ptrSpeed() < 900 && !S.ptr.down;
    if (S.ptr.down) { R.then = 'pet'; R.phase = 'out'; return reactStep(); }
    if (!near) { R.leftAt = R.leftAt || S.simT; if (S.simT - R.leftAt >= SNIFF_LEAVE_MS) { R.phase = 'out'; return reactStep(); } }
    else R.leftAt = 0;
  }
  if (cat.i < H[0]) { cat.i++; return; }
  R.phase = 'hold';
  if (cat.i >= H[1]) R.dir = -1; else if (cat.i <= H[0]) R.dir = 1;
  cat.i = clamp(cat.i + R.dir, H[0], H[1]);
  if (R.why === 'pet') heartBeat(R);
}
// one heart every 260 ms while he enjoys it (12-05: one per frame at random crowded them into a blob nobody saw)
function heartBeat(R) { if (S.simT - (R.heartAt || -1e9) >= 260) { R.heartAt = S.simT; spawnHeart(); } }
function finishReact() {
  const R = cat.react, hub = C[R.name].frm, d = S.ptr.down; cat.react = null;
  // pressed while it ended (a press during the sniff; or during the hat, lower down): the hand's own reaction next
  if ((R.then || R.why === 'hat') && d && d.pet && reactFor(d.why || 'pet', hub)) return startReact(reactFor(d.why || 'pet', hub), d.why || 'pet');
  // a long pet and the hand went away (not resting on him): he reaches after it
  if (R.why === 'pet' && hub === 'FS' && C['fs-retain'] && S.simT - R.petSince >= LONG_PET_MS && !catHit(S.ptr.x, S.ptr.y))
    return startReact('fs-retain', 'retain');
  if (cat.act === 'pet' && S.goal.kind !== 'happy') cat.act = 'idle';
  hold(hub, R.why === 'retain' ? 600 : 350);
}
// your hand near his face: within 0.9 of his height of the top third of his drawn box, not on him
function handNearFace() {
  const p = S.ptr; if (p.x < 0) return false;
  const r = catRect(), fx = r.x + r.w / 2, fy = r.y + r.h * 0.3;
  return !catHit(p.x, p.y) && Math.hypot(p.x - fx, p.y - fy) < 0.9 * r.h;
}
// stroking him with the pointer, no button (12-05 Landy: 「好像没触发啊？」 the press-and-hold was not what a hand on a
// trackpad does): two turns back and forth within 1.4 s over his frame box = petting; it lasts while the pointer keeps
// moving on him, and ends when it leaves him or rests 0.9 s
const STROKE_TURNS = 2, STROKE_WINDOW = 1400, STROKE_REST = 900;
function strokeTrack(x, y, now) {
  const st = S.ptr.stroke, r = catRect(), m = 4;
  if (!(x >= r.x - m && x <= r.x + r.w + m && y >= r.y - m && y <= r.y + r.h + m)) { S.ptr.stroke = { ax: [x, 0], ay: [y, 0], turns: [], last: 0, on: false }; return; }
  st.last = now;
  const turn = (a, v, min) => {   // a = [extreme, dir]: a new extreme the same way, or a turn once it comes back min px
    if (!a[1]) { if (Math.abs(v - a[0]) >= min) { a[1] = Math.sign(v - a[0]); a[0] = v; } return false; }
    if ((v - a[0]) * a[1] > 0) { a[0] = v; return false; }
    if (Math.abs(v - a[0]) >= min) { a[1] = -a[1]; a[0] = v; return true; }
    return false;
  };
  if (turn(st.ax, x, Math.max(6, 0.12 * r.w)) || turn(st.ay, y, Math.max(6, 0.1 * r.h))) st.turns.push(now);
  st.turns = st.turns.filter(t => now - t < STROKE_WINDOW);
  if (st.turns.length >= STROKE_TURNS) st.on = true;
}
function strokeActive() {
  const st = S.ptr.stroke; if (!st.on) return false;
  if (now() - st.last > STROKE_REST) { st.on = false; st.turns = []; return false; }
  return true;
}
const petting = () => (S.ptr.down && S.ptr.down.pet && S.ptr.down.why !== 'hat') || (strokeActive() && !onHat(S.ptr.x, S.ptr.y));
// the sniff leans the way he faces (fs-sniff v2, 奶盖 12-05: drawn towards the right, mirrored with him); the front sit
// mirrored to face the hand would pop (its mirror overlaps 0.81), so he sniffs a hand on his side or in front of him
function handOnHisSide() { const r = catRect(); return (S.ptr.x - (r.x + r.w / 2)) * cat.facing >= -0.15 * r.w; }
// ---- the hat (HAT packs: fs-hat, batch 7, 小导演 12-05). Your hand on the top of his head while he sits facing you rubs
// his beret askew (the old 11-18 demo's rule; Landy then: 「现在怎么摸歪他的帽子？」); lower down it is petting, as before.
// The hat zone: clip.hatZone, measured on the front sit by build_director.py (the beret and the ears beside it, the top
// ~24% of him), a little above it too (a stroke runs over his head). Pressed there, or stroking there (strokeActive):
//   in     to rubLoop's first frame, quick (he answers the hand at once)
//   rub    back and forth in rubLoop (ears flat, eyes shut) while the rubbing goes on
//   tilt   let go: on into tiltHold, the hat tipped to one side, dazed there (back and forth, slow) for HAT_TILT_MS; your
//          hand on it again there = back into rubLoop frame by frame
//   fix    fixFrom to the end: he raises a paw and puts the beret right himself, the front sit again
//   leave  a new goal, once your hand is off: before tiltHold back to the nearest exit on the way in at 2x (the rub
//          undone, the hat as it was); from tiltHold on he skips the daze and fixes it at HAT_FIX_X to the end exits.
//          Never off somewhere else with the hat askew
const HAT = !!(C['fs-hat'] && C['fs-hat'].hatZone);
const HAT_TILT_MS = [1200, 2000], HAT_FIX_X = 1.75, HAT_ABOVE = 24;   // HAT_ABOVE: canvas px above the zone that still count
// sitting facing you: on a front-sit hub or idle, or in a front-sit -> front-sit clip (the draft, the reactions)
function inFS() { const c = clip(); return c.kind === 'hub' || c.kind === 'idle' ? c.hub === 'FS' : c.frm === 'FS' && c.to === 'FS'; }
function hatZoneHit(px, py, above) {
  if (!HAT || !inFS() || px < 0) return false;
  const z = C['fs-hat'].hatZone, m = 3 / V.k, cx = REFX + (px - cat.fx) * cat.facing / V.k, cy = GROUND + (py - cat.fy) / V.k;
  return cx >= z[0] - m && cx <= z[2] + m && cy <= z[3] + m && cy >= z[1] - m - above;
}
const onHat = (px, py) => hatZoneHit(px, py, HAT_ABOVE);
const overHead = (px, py) => hatZoneHit(px, py, 1e4);   // anywhere over his head down to the zone's bottom
const handWhy = (px, py, hub) => (hub === 'FS' && reactFor('hat', 'FS') && onHat(px, py) ? 'hat' : 'pet');
const rubbing = () => (S.ptr.down && S.ptr.down.pet && S.ptr.down.why === 'hat') || (strokeActive() && onHat(S.ptr.x, S.ptr.y));
function hatStep() {
  const R = cat.react, c = clip(), L = c.rubLoop, T = c.tiltHold, last = c.frames.length - 1, rub = rubbing();
  if (!R.leaving && cat.goalVer !== S.goalVer && !rub) {
    R.leaving = true;
    if (cat.i < T[0]) { R.phase = 'leave'; R.exit = Math.max(...c.exits.filter(x => x <= cat.i)); }
    else { R.phase = 'fix'; R.exit = Math.min(...c.exits.filter(x => x >= Math.max(cat.i, c.fixFrom))); }
    S.exitLog.push({ clip: cat.clip, from: cat.i, exit: R.exit, frames: Math.abs(R.exit - cat.i), dir: R.exit > cat.i ? 'forward' : R.exit < cat.i ? 'backward' : 'here' });
  }
  if (R.phase === 'leave') { if (cat.i === R.exit) return hatEnd(); cat.i += Math.sign(R.exit - cat.i); return; }
  if (R.phase === 'in') { if (cat.i < L[0]) { cat.i++; return; } R.phase = 'rub'; R.dir = 1; }
  if (R.phase === 'back') {   // rubbed again while dazed: back into rubLoop frame by frame
    if (rub && cat.i > L[1]) { cat.i--; return; }
    R.phase = rub ? 'rub' : 'tilt'; R.dir = -1; R.until = 0;
  }
  if (R.phase === 'rub') {
    if (rub) { if (cat.i >= L[1]) R.dir = -1; else if (cat.i <= L[0]) R.dir = 1; cat.i += R.dir; return; }
    R.phase = 'tilt'; R.until = 0;
  }
  if (R.phase === 'tilt') {
    if (rub) { R.phase = 'back'; cat.i--; return; }
    if (cat.i < T[0]) { cat.i++; return; }
    if (!R.until) { R.until = S.simT + HAT_TILT_MS[0] + (HAT_TILT_MS[1] - HAT_TILT_MS[0]) * drnd(); R.dir = 1; }
    if (S.simT < R.until) { if (cat.i >= T[1]) R.dir = -1; else if (cat.i <= T[0]) R.dir = 1; cat.i += R.dir; return; }
    R.phase = 'fix';
  }
  if (R.exit != null && cat.i >= R.exit) return hatEnd();
  if (cat.i >= last) return finishReact();
  cat.i++;
}
// the frame time, of the clip's own: quick in, the rub at the clip's pace, the tip into the daze slower, the way back into
// the rub at the clip's pace (0.6x snapped the beret back, 1.4x felt slow to answer the hand: hydrogen 12-06), the daze
// slow, the fix at the clip's pace (HAT_FIX_X quicker when he is needed elsewhere), out to the exit on the way in at 2x
function hatPace(R) {
  if (R.phase === 'in') return 0.6;
  if (R.phase === 'back') return 1;
  if (R.phase === 'leave') return 0.5;
  if (R.phase === 'tilt') return R.until ? 1.6 : 1.5;
  if (R.phase === 'fix' && R.leaving) return 1 / HAT_FIX_X;
  return 1;
}
function hatEnd() { cat.react = null; decide('FS', 'exit'); }   // at an exit frame: straight into the next clip
// how fast the pointer moves (px/s over the last ~0.16 s; 0 once it has stopped)
function ptrSpeed() {
  const h = S.ptr.hist, t = now(); if (!h.length || t - h[h.length - 1][2] > 160) return 0;
  const a = h.find(q => t - q[2] < 160) || h[0], b = h[h.length - 1]; if (a === b) return 0;
  return Math.hypot(b[0] - a[0], b[1] - a[1]) / Math.max(0.016, (b[2] - a[2]) / 1000);
}
// each frame: a press held long enough (or stroked) becomes petting; a hand held still by his face becomes sniffing
function pointerRules() {
  const d = S.ptr.down, t = now();
  if (S.ptr.lure && (d || t - S.ptr.lure.t >= LURE_SETTLE)) {   // a fast burst: a swipe past him, or your hand coming to him
    const L = S.ptr.lure, r = catRect(), m = LURE_ON * r.h; S.ptr.lure = null;
    const onHim = S.ptr.x >= r.x - m && S.ptr.x <= r.x + r.w + m && S.ptr.y >= r.y - m && S.ptr.y <= r.y + r.h + m;
    if (!d && !onHim && ready() && started) lureSwipe(L.x, L.y, L.vx, L.vy);
  }
  // a press becomes your hand: on the hat zone (front sit) rubbing his beret, lower down petting him; during the hat it
  // is still your hand (rubbing again, or petting once the hat is put right), never a click
  if (d && !d.pet && (d.moved || t - d.t > PRESS_MS) && (reactHub() || (cat.react && (cat.react.why === 'sniff' || cat.react.why === 'hat')))) {
    const hub = reactHub(), why = handWhy(d.x, d.y, hub || C[cat.react.name].frm);
    if (cat.react || reactFor(why, hub)) { d.pet = true; d.why = why; if (!cat.react) cat.wantReact = why; }
  }
  if (cat.react && cat.react.why === 'pet' && petting() && cat.react.phase === 'out') { cat.react.phase = 'in'; }   // his again while letting go
  if (!d && strokeActive() && !cat.react && !cat.wantReact && reactHub()) {
    const why = handWhy(S.ptr.x, S.ptr.y, reactHub()); if (reactFor(why, reactHub())) cat.wantReact = why;
  }
  // no sniffing a hand over his head (the old rule): there it is about to rub his hat
  if (!d && !strokeActive() && !cat.react && !cat.wantReact && C['fs-sniff'] && reactHub() === 'FS' && handNearFace() && handOnHisSide() && ptrSpeed() < 260 && !overHead(S.ptr.x, S.ptr.y)) {
    S.ptr.stillNear = S.ptr.stillNear || t; if (t - S.ptr.stillNear > SNIFF_STILL_MS) { S.ptr.stillNear = 0; wantReact('sniff'); }
  } else S.ptr.stillNear = 0;
}
function spawnHeart() {
  const r = catRect(); hearts.push({ x: r.x + r.w * (0.4 + rnd() * 0.3), y: r.y + 4, t: S.simT, dx: (rnd() - 0.3) * 8 });
}

// ---------------------------------------------------------------- reduced motion: no walking, he is simply there
// The system's reduced motion, switched on while he runs (world.mjs reads it every frame; Terra #339): everything comes to
// rest at once and nothing of his is lost (reducedPose then holds him on his resting hub); switched off, he goes on from
// there. What he was at waits for him with no time limit: the setting broke it off, not he
let stillness = false;
function becomeStill() {
  const c = clip();
  if (cat.draft && cat.clip === 'fs-draft' && cat.draft.phase !== 'out') S.resume = { kind: 'draft', frame: Math.max(0, cat.i) };
  if (cat.xa && cat.clip === 'ss-groom' && (!c.groomLoop || cat.i <= c.groomLoop[1])) S.resume = { kind: 'groom', frame: Math.max(0, cat.i) };
  if (hatAskew()) S.hatKept = true;
  cat.leap = null;
}
// every frame he is held still, and so for what your hand does meanwhile (Terra #339: a ball let go then hung in the air):
// nothing moves; it is simply where it would come to rest. The plane down where it lands (or where his paws had it), a
// ball let go or rolling at its stop on the floor (one set against the top edge stays up there: throwBall decided that),
// on screen; a toy given is just there (giveBall, giveDraft, givePlane), with nothing for him to go after
function settleStill() {
  if (plane && (plane.phase === 'fly' || plane.phase === 'slide')) Object.assign(plane, { phase: 'rest', x: plane.rest, h: 0, pitch: 0, v: 0, fly: null, landedAt: -1e9 });
  if (plane && plane.phase === 'held') Object.assign(plane, { phase: 'caught', h: 0, pitch: 0, held: null, landedAt: -1e9 });
  if (ball && !ball.held && (ball.air || ball.v || ball.vx || ball.vh || (!ball.ceil && ball.h))) {
    Object.assign(ball, { x: ball.ceil ? ball.x : stillStop(), h: ball.ceil ? ballTop() : 0, v: 0, a: 0, vx: 0, vh: 0, air: false });
  }
  gift = null;
}
// where a ball let go or rolling comes to rest when it cannot move: its stop, on screen and never under the box (ballFits;
// Terra #339: let go over the box it lay in it, and was saved there). A roll stops at the box's near side (it would have
// bounced off it, never gone through); one that comes down on it lands beside it, on the side it was going (else the
// nearer; the right on a tie, where a drop on its top rolled off in Terra's run)
function stillStop() {
  const fl = seg('floorL'), r = ballR(), b = boxGeom();
  let x = ball.v && ball.a ? ball.x + (ball.dir || 0) * ball.v * ball.v / (2 * ball.a) : ball.x;
  if (b && ball.v && ball.dir) {
    const near = ball.dir > 0 ? b.x0 - r : b.x1 + r;
    if ((near - ball.x) * ball.dir >= 0 && (x - near) * ball.dir > 0) x = near;
  }
  if (fl) x = clamp(x, fl.x0 + r, fl.x1 - r);
  if (!b || ballFits(x)) return x;
  const dir = Math.sign(ball.v ? ball.dir || 0 : ball.vx || 0), at = x;
  const sides = [b.x0 - r - 1, b.x1 + r + 1].sort((p, q) => (dir ? (q - p) * dir : Math.abs(p - at) - Math.abs(q - at)) || q - p);
  return sides.find(ballFits) ?? x;
}
function wakeFromStill() {
  if (S.idle && S.idle.trip && !S.idle.trip.done) S.idle.trip = null;   // the way up the wall he was on: planned again
  if (ball && ball.ceil) wantFetch();
  cat.holdMs = 0; S.goalVer++;   // the hub frame he was held on is over: he decides afresh
}
function reducedPose() {
  const t = targetOf(); if (t) { cat.seg = t.seg; cat.fx = t.x; }
  cat.path = null; cat.walk = null; cat.fade = null; cat.hop = null; cat.bridge = null; cat.react = null; cat.wantReact = null; cat.wall = null; cat.rev = false; cat.draft = null; cat.xa = null; cat.play = null; cat.pounce = null; cat.back = false; cat.alpha = 1; cat.goalVer = S.goalVer; cat.holdMs = 1e9;
  cat.act = 'idle'; cat.clip = 'hub-' + (S.restHub || 'FS');
  cat.i = 0; const s = seg(cat.seg); if (s) cat.fy = s.y;
}

// ---------------------------------------------------------------- drawing
function drawFrameOn(g, f, x, y, facing, k) {
  const [ax, ay, w, h, ox, oy, aid] = WD.frames[f], s = WD.scale, atlas = atlases[aid || 0]; if (!atlas) return;
  const cw = w / s * k, ch = h / s * k, sy = y + (oy - GROUND) * k;
  if (facing > 0) g.drawImage(atlas, ax, ay, w, h, x + (ox - REFX) * k, sy, cw, ch);
  else { const sx = x - (ox + w / s - REFX) * k; g.save(); g.translate(sx + cw, sy); g.scale(-1, 1); g.drawImage(atlas, ax, ay, w, h, 0, 0, cw, ch); g.restore(); }
}
// the hearts were sized for a 64 px cat on the page; on the desktop they grow with him
function drawHearts() {
  const q0 = S.size / 64;
  for (let i = hearts.length - 1; i >= 0; i--) {
    const q = hearts[i], u = (S.simT - q.t) / 1500; if (u >= 1 || u < 0) { hearts.splice(i, 1); continue; }
    const x = q.x + q.dx * q0 * u, y = q.y - 22 * q0 * u, z = (3.2 + 2 * Math.min(1, u * 5)) * q0;
    ctx.globalAlpha = 1 - u * u; ctx.fillStyle = '#ef7d8e'; ctx.beginPath();
    ctx.moveTo(x, y + z * 0.4); ctx.bezierCurveTo(x, y, x - z, y, x - z, y + z * 0.4); ctx.bezierCurveTo(x - z, y + z * 0.85, x, y + z * 1.15, x, y + z * 1.45);
    ctx.bezierCurveTo(x, y + z * 1.15, x + z, y + z * 0.85, x + z, y + z * 0.4); ctx.bezierCurveTo(x + z, y, x, y, x, y + z * 0.4); ctx.fill();
  }
  ctx.globalAlpha = 1;
}
// his box, closed (he sits on it; the open box he hides in waits for its own frames): the colours and the paw print of
// the 11-18 box, drawn behind him. It fades in over BOX_FADE_MS when you give it to him.
const BOX_FADE_MS = 600;
function drawBox() {
  const b = boxGeom(); if (!b) return;
  const a = clamp((S.simT - (T.box.born || -1e9)) / BOX_FADE_MS, 0, 1); if (a <= 0) return;
  const L = b.x0, R = b.x1, bot = b.bottom, F = b.top, d = 0.07 * S.size, ln = Math.max(1, 0.006 * S.size);
  ctx.save(); ctx.globalAlpha = a; ctx.lineJoin = 'round'; ctx.strokeStyle = 'rgba(112,72,40,0.36)'; ctx.lineWidth = ln;
  ctx.fillStyle = 'rgba(120,80,50,0.16)'; ctx.beginPath(); ctx.ellipse((L + R) / 2, bot + 0.01 * S.size, (R - L) * 0.56, 0.04 * S.size, 0, 0, Math.PI * 2); ctx.fill();
  const lid = ctx.createLinearGradient(0, F - d, 0, F); lid.addColorStop(0, '#e2b682'); lid.addColorStop(1, '#d4a26c');   // the top, seen a little from above
  ctx.beginPath(); ctx.moveTo(L, F); ctx.lineTo(L + d, F - d); ctx.lineTo(R - d, F - d); ctx.lineTo(R, F); ctx.closePath(); ctx.fillStyle = lid; ctx.fill(); ctx.stroke();
  ctx.strokeStyle = 'rgba(150,110,70,0.45)'; ctx.beginPath(); ctx.moveTo((L + R) / 2, F - d); ctx.lineTo((L + R) / 2, F); ctx.stroke();   // where the flaps meet
  const g = ctx.createLinearGradient(0, F, 0, bot); g.addColorStop(0, '#d09a62'); g.addColorStop(1, '#b57c47');
  ctx.fillStyle = g; ctx.strokeStyle = 'rgba(112,72,40,0.36)'; ctx.fillRect(L, F, R - L, bot - F); ctx.strokeRect(L, F, R - L, bot - F);
  ctx.strokeStyle = 'rgba(255,236,206,0.55)'; ctx.lineWidth = Math.max(1, 0.012 * S.size); ctx.beginPath(); ctx.moveTo(L + 0.01 * S.size, F + 0.008 * S.size); ctx.lineTo(R - 0.01 * S.size, F + 0.008 * S.size); ctx.stroke();
  const px = (L + R) / 2 + b.w * 0.22, py = F + b.h * 0.55, u = 0.02 * S.size;   // his paw print on the front (宪宪的纸箱)
  ctx.fillStyle = 'rgba(122,74,40,0.42)'; ctx.translate(px, py); ctx.rotate(-0.18);
  ctx.beginPath(); ctx.ellipse(0, u * 0.9, u * 1.5, u * 1.2, 0, 0, Math.PI * 2); ctx.fill();
  for (const [tx, ty] of [[-1.55, -0.6], [-0.55, -1.45], [0.55, -1.45], [1.55, -0.6]]) { ctx.beginPath(); ctx.ellipse(tx * u, ty * u, u * 0.52, u * 0.62, 0, 0, Math.PI * 2); ctx.fill(); }
  ctx.restore();
}
function render(g) {
  ctx = g;
  ctx.setTransform(V.dpr, 0, 0, V.dpr, 0, 0); ctx.clearRect(0, 0, V.W, V.H);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  if (!ready() || !started) return;
  drawBox();      // behind him: he sits on it, or walks along the floor in front of it
  drawPapers();   // behind him and under his shadow: he sits on or next to his sheet
  drawBalls();
  drawPlanes(false);
  if (cat.seg) { ctx.globalAlpha = cat.alpha; ctx.fillStyle = 'rgba(120,80,50,0.13)'; ctx.beginPath(); ctx.ellipse(cat.fx, cat.fy, (WALKCLIPS.has(cat.clip) || cat.clip === 'hub-ST' ? 120 : 95) * V.k, Math.max(1.5, 11 * V.k), 0, 0, Math.PI * 2); ctx.fill(); }
  ctx.globalAlpha = cat.alpha; drawFrameOn(ctx, curFrame(), cat.fx, cat.fy, cat.facing, V.k); ctx.globalAlpha = 1;
  drawPlanes(true);
  drawHearts();
}
// everything a frame would show, so the mount repaints only when it changes (a still cat on a hub frame costs nothing)
const q1 = v => Math.round(v * 2) / 2;
function renderKey() {
  if (!ready() || !started) return 'waiting:' + atlases.filter(Boolean).length;
  const fade = (born, ms) => (born == null ? 1 : clamp((S.simT - born) / ms, 0, 1));
  const parts = [curFrame(), q1(cat.fx), q1(cat.fy), cat.facing, +cat.alpha.toFixed(2), V.W, V.H, V.dpr, S.size];
  for (const P of [oldPaper, paper]) if (P) parts.push('p', q1(paperNear(P) || 0), P.side, +(P.gone != null ? 1 - fade(P.gone, PAPER_FADE_MS) : fade(P.born, PAPER_FADE_MS)).toFixed(2));
  for (const B of [oldBall, ball]) if (B) parts.push('b', q1(B.x), q1(B.h || 0), +B.rot.toFixed(2), +(B.gone != null ? 1 - fade(B.gone, BALL_FADE_MS) : fade(B.born, BALL_FADE_MS)).toFixed(2));
  if (T.box) parts.push('x', q1(T.box.x), +fade(T.box.born, BOX_FADE_MS).toFixed(2));
  for (const Q of [oldPlane, plane]) if (Q) parts.push('pl', q1(Q.x), q1(Q.h), Q.phase, +(Q.pitch || 0).toFixed(2), Q.gone != null ? +(1 - fade(Q.gone, PLANE_FADE_MS)).toFixed(2) : +fade(Q.landedAt, PLANE_SETTLE_MS).toFixed(2));
  for (const h of hearts) parts.push('h', h.t, Math.round((S.simT - h.t) / 16));
  return parts.join(',');
}

function settled() {
  const t = targetOf();
  if (!atTarget(t) || cat.fade || cat.hop || cat.walk || cat.wall || (cat.path && cat.path.length)) return false;
  const kk = clip().kind, hub = kk === 'idle' || kk === 'hub' ? clip().hub : cat.draft && cat.clip === 'fs-draft' ? 'FS' : cat.xa && cat.clip === cat.xa.name ? cat.xa.hub : null;
  return cat.act === 'idle' && !!hub;
}
// the pose he rests in now, for the scene the Host keeps: a sit, the loaf or the nap (moving, on the wall or playing: the
// pose he will settle into, the front sit)
function restHub() {
  const k = clip().kind, h = k === 'idle' || k === 'hub' ? clip().hub : cat.xa && cat.clip === cat.xa.name ? cat.xa.hub : cat.draft ? 'FS' : null;
  return h === 'SS' || h === 'LOAF' || h === 'NAP' || h === 'FS' ? h : 'FS';
}

// ---------------------------------------------------------------- gifts: what you give him from the companion menu (逗宪宪)
// Landy 12-08: 「点击猫猫……唤出 纸片也好 飞机也好 纸团也好 纸箱也好 和你互动」. Each gift starts his own play with it
// at once, from whatever he is doing (an idle loop leaves through its exits, as for a new goal):
//   ball   a paper ball rolls in from the far edge of the screen and stops BALL_GIFT of his heights in front of him; once it
//          has stopped he gets up, faces it, walks closer if he must, crouches, wiggles and pounces on it (the ball play)
//   draft  his sheet is laid beside him (the old one fading out where it lay) and he pulls it in and studies it
//   box    the box fades in on the floor beside him (or, when he has one, stays where it is) and he jumps up onto it
// On the box he first jumps down for the ball or the sheet (they live on the floor).
const BALL_GIFT = 2.2;
let gift = null;   // { kind, t }: a gift waiting for him to be free (on the floor, settled)
function floorSpotNear(x) { const fl = seg('floorL'); return { key: 'here', seg: 'floorL', off: clamp(x, fl.x0, fl.x1) - fl.x0 }; }
function goIdleAt(spot) { S.idle = { ...(S.idle || {}), spot, arrived: false, relocateAt: Infinity, napped: false, trip: null }; setGoal({ kind: 'idle' }); }
function giveBall() {
  if (!BALL || !ready() || !started) return false;
  measure();
  const fl = seg('floorL'), from = cat.fx < V.W / 2 ? 1 : -1;   // the far side: it comes towards him across the open floor
  const r = ballR(), edge = from > 0 ? V.W + r : -r;
  let stop = cat.fx + from * BALL_GIFT * S.size; stop = clamp(stop, fl.x0, fl.x1);
  if (!ballFits(stop)) stop = cat.fx - from * BALL_GIFT * S.size;
  if (!ballFits(stop)) return false;
  if (reduced()) { placeBall(stop, S.simT - BALL_FADE_MS); return true; }   // held still: it is simply there (as the plane)
  placeBall(edge, S.simT - BALL_FADE_MS);
  const dist = Math.abs(stop - edge), T2 = clamp(dist / (3 * S.size), 1.1, 2.4);
  ball.v = 2 * dist / T2; ball.a = ball.v / T2; ball.dir = -from;
  S.rolls.push({ t: Math.round(S.simT), from: Math.round(edge), dir: -from, dist: Math.round(dist), gift: true }); if (S.rolls.length > 100) S.rolls.shift();
  gift = { kind: 'ball', t: S.simT };
  if (cat.play) cat.play.end = true;   // whatever play he is in, he leaves it for this one
  return true;
}
function giveDraft() {
  if (!DRAFT || !ready() || !started) return false;
  if (reduced()) return layGiftDraft();   // held still: the sheet is simply there; he studies it once motion is back
  gift = { kind: 'draft', t: S.simT };
  if (cat.play) cat.play.end = true;
  return true;
}
function giveBox() {
  if (!ready() || !started) return false;
  measure();
  if (!T.box) {
    const w = BOX_W * S.size, fl = seg('floorL'), side = cat.fx < V.W / 2 ? 1 : -1;
    const fits = x => x - w / 2 >= 4 && x + w / 2 <= V.W - 4;
    let x = cat.fx + side * 1.6 * S.size; if (!fits(x)) x = cat.fx - side * 1.6 * S.size;
    if (!fits(x)) x = clamp(cat.fx, w / 2 + 4, V.W - w / 2 - 4);
    T.box = { x, born: S.simT }; measure();
    if (ball && !ballFits(ball.x)) { oldBall = { ...ball, v: 0, gone: S.simT }; ball = null; }   // no ball under the box
    void fl;
  }
  gift = { kind: 'box', t: S.simT };
  if (cat.play) cat.play.end = true;
  return true;
}
// each frame: a gift starts as soon as he can take it
function giftStep() {
  if (!gift) return;
  if (cat.play || cat.react || cat.wantReact || cat.pounce || !reactHub()) return;   // free: still, on a hub or an idle loop
  const k = gift.kind;
  if (k === 'box') {
    if (!seg('box')) { gift = null; return; }
    gift = null; if (cat.seg !== 'box') goIdleAt({ key: 'boxtop', seg: 'box' }); else S.goalVer++;
    return;
  }
  if (cat.seg !== 'floorL') {   // on the box: down to the floor first (once), by the toy or where he stands
    if (gift.down) { if (S.idle && S.idle.arrived) gift = null; return; }   // there and still up: no way down, it waits no longer
    const toy = k === 'ball' && ball ? ball.x : k === 'plane' && plane ? plane.rest : null;
    gift.down = true; goIdleAt(floorSpotNear(toy != null ? toy - Math.sign(toy - cat.fx || 1) * 1.5 * S.size : cat.fx + 1.5 * S.size));
    return;
  }
  if (k === 'ball') {
    if (!ball || ball.held || ball.ceil) { gift = null; return; }
    gift = null;   // up at once, while it still rolls in (it used to wait for it to stop: Landy 12-15 「太端着」) cat.goalVer = S.goalVer; cat.path = null;
    cat.play = { mode: 'ball', phase: 'start', kick: true, gift: true, hit: true, wiggles: drnd() < WIGGLE_NONE ? 0 : 1, w: 0 };
    S.plays.push({ mode: 'ball', gift: true, t: Math.round(S.simT), ball: Math.round(ball.x) }); if (S.plays.length > 100) S.plays.shift();
    return;
  }
  if (k === 'plane') {   // he gets up at once and watches it come down (playDecide holds him standing till it stops)
    if (!plane || plane.phase === 'caught') { gift = null; return; }
    gift = null; cat.goalVer = S.goalVer; cat.path = null;
    cat.play = { mode: 'plane', phase: 'start', kick: true, gift: true, tries: 0, wiggles: drnd() < WIGGLE_NONE ? 0 : 1, w: 0, high: !!(plane.fly && plane.fly.high) };
    return;
  }
  if (k === 'draft') { gift = null; layGiftDraft(); }
}
// the sheet you give him: where he is now becomes his spot; it is laid on the side he faces (or the other, when that side
// has no room); false when neither has
function layGiftDraft() {
  const I0 = S.idle, keep = paper, keepOld = oldPaper, facing = cat.facing;
  const I = I0 && I0.spot && I0.spot.seg === 'floorL' ? I0 : null;
  const spot = I && I.arrived ? I.spot : floorSpotNear(cat.fx);
  S.idle = { ...(I0 || {}), spot, arrived: true, since: S.simT, relocateAt: S.simT + rr(16000, 26000), trip: null };
  const P = paperAt(spot.key), reach = P && paperReach(P) != null;
  if (!reach) {
    if (paper && paper.key === spot.key) paper = null;   // laid again here: this one replaces it
    if (!layPaper(S.idle, S.simT)) {
      cat.facing = -facing;
      // nowhere to lay it (the box on both sides): nothing changes, his sheet and his spot stay as they were (Terra #339:
      // the refused gift had already taken his sheet away, and the scene saved it gone)
      if (!layPaper(S.idle, S.simT)) { cat.facing = facing; paper = keep; oldPaper = keepOld; S.idle = I0; return false; }
    }
  }
  Object.assign(S.idle, { draft: true, drafted: false, giftDraft: true });
  S.goalVer++;   // out of what he is doing, through its exits, and into the draft
  return true;
}

// ---- what a kept scene left unfinished (Terra #339; the card's Phase C rule, F336: kept till he really takes it up, a ball,
// your hand or the box only put it off). The new clips are not the card's frame for frame: each is taken up from where it
// starts on its hub, the beret from the daze (tiltHold), a groom or a draft from their first frame
function startKeptHat(at = C['fs-hat'].tiltHold[0]) {
  S.hatKept = false;
  cat.react = { name: 'fs-hat', why: 'hat', phase: 'tilt', dir: 1, t0: S.simT, petSince: 0, leftAt: 0 };
  play('fs-hat', at);
}
function takeUpKept(hub) {
  if (S.hatKept) { if (hub !== 'FS' || cat.react) return false; startKeptHat(); return true; }   // the beret first
  const K = waiting(); if (!K) return false;
  if (K.kind === 'groom') { if (hub === 'FS') { play('fs-to-ss'); return true; } return hub === 'SS' && startExtra('ss-groom'); }
  // a draft: by its own sheet, facing it, sitting facing you (Terra #339: not a new sheet laid somewhere else meanwhile);
  // elsewhere he gets up and goes there; the wrong way round he stands up and turns (act: ST)
  const x = seatBy(true);
  if (x == null) { S.resume = null; return false; }   // its sheet gone, or no seat by it on the floor: nothing to go on with
  if (!atSeat(x)) { goSit(x); hold(hub, 100); return true; }
  if (cat.facing !== paper.side) { if (hub === 'FS' || hub === 'SS') { play(hub === 'FS' ? (WSET ? 'fs-to-ws' : 'fs-to-ss') : UP); return true; } return false; }
  if (hub === 'SS') { play('ss-to-fs'); return true; }
  if (hub !== 'FS') return false;
  if (paperReach(paper) == null) relayPaper();   // sat down near it but not at it (closer than a walk): it is his, put under his paw
  return startDraft(paper);
}
// what waits for him: a kept one always; one cut short in this session only while his own life is on
function waiting() { const K = putOff(); return K && !(K.at != null && !S.behavior) ? K : null; }
// where he sits to study his sheet: his paw at reachPeak comes down PAPER_INSET onto it (as layPaper lays it); null off
// the floor or without a sheet
function draftSeat() {
  const P = paper, D = C['fs-draft'], fl = seg('floorL'); if (!P || !DRAFT || !fl || !Number.isFinite(P.nx)) return null;
  const x = P.nx - P.side * (D.pawX[D.reachPeak] - REFX - PAPER_INSET) * V.k;
  return x >= fl.x0 && x <= fl.x1 ? x : null;
}
const atSeat = x => cat.seg === 'floorL' && Math.abs(cat.fx - x) <= tolFor('floorL');
function goSit(x) {
  S.idle = { ...(S.idle || {}), spot: { key: 'here', seg: 'floorL', off: x - seg('floorL').x0 }, arrived: false, relocateAt: Infinity, napped: false, trip: null, lastIdle: null };
  setGoal({ kind: 'idle' });
}
// standing by his seat facing away from a draft that waits: round to it before he sits (act)
function keptTurn() { const K = waiting(), x = K && K.kind === 'draft' && !S.hatKept ? draftSeat() : null; return x != null && atSeat(x) && cat.facing !== paper.side; }
// the same sheet, laid again where his paw comes down (it fades out there and in here, as when he takes it along)
function relayPaper() {
  const D = C['fs-draft'];
  oldPaper = { ...paper, gone: S.simT };
  paper = { ...paper, nx: cat.fx + paper.side * (D.pawX[D.reachPeak] - REFX - PAPER_INSET) * V.k, born: S.simT };
}
// a kept draft as he starts: where his paw reaches his sheet (where he was, if it does from there), facing it
function sitByPaper() {
  if (paper && paperReach(paper) != null) return true;
  const x = seatBy(false); if (x == null) return false;
  cat.fx = x; cat.facing = paper.side; return paperReach(paper) != null;
}
// his seat by the sheet: on its near-edge side, else at its other end (it lies where it lay, turned round: by a wall the
// near side can be off the floor; the card tried both too); null when neither is on the floor. fade: it is on screen
function seatBy(fade) {
  let x = draftSeat(); if (x != null || !paper) return x;
  turnPaper(); x = draftSeat();
  if (x == null) turnPaper(); else if (fade) { oldPaper = { ...paper, side: -paper.side, nx: paper.nx + paper.side * paperW(), gone: S.simT }; paper.born = S.simT; }
  return x;
}
// the same sheet, the same place on the floor, its near edge at the other end
function turnPaper() { paper.nx += paper.side * paperW(); paper.side = -paper.side; }   // side +1: [nx, nx+w] = side -1 at nx+w
// askew from the daze on (before it, leaving undoes the rub) until the fix has played out, or kept and not yet taken up
function hatAskew() {
  const R = cat.react;
  return S.hatKept || (!!R && R.why === 'hat' && cat.clip === 'fs-hat' && cat.i >= C['fs-hat'].tiltHold[0]);
}
function activityNow() {
  if (cat.draft && cat.clip === 'fs-draft') return { kind: 'draft', frame: Math.max(0, cat.i), active: true };
  if (cat.xa && cat.xa.name === 'ss-groom' && cat.clip === 'ss-groom') return { kind: 'groom', frame: Math.max(0, cat.i), active: true };
  const K = putOff();
  return K ? { kind: K.kind, frame: K.frame, active: false } : null;
}
// A groom or a draft cut short in this session (a toy, your hand, a new place to go; the card's AC-A4/A5) is his to go
// back to for IN_SESSION_RESUME_MS, as on the card; one a kept scene left unfinished has no such limit (it has no at)
const IN_SESSION_RESUME_MS = 120000;
function putOff() {
  const K = S.resume;
  if (K && K.at != null && S.simT - K.at >= IN_SESSION_RESUME_MS) S.resume = null;
  return S.resume;
}
function cutShort(kind) { S.resume = { kind, frame: Math.max(0, cat.i), at: S.simT }; }

// ---------------------------------------------------------------- the loop (engine time; the mount stops it while hidden)
const START_X = 0.42;   // where a new scene starts him, his share of the floor
function startCat() {
  started = true; measure();
  const fl = seg('floorL'), R = S.restore; S.restore = null;
  cat.seg = 'floorL'; cat.fy = fl.y;
  if (R) {   // the scene the Host kept: he is back where he was, in the pose he was resting in
    cat.fx = clamp(R.x, fl.x0, fl.x1); cat.facing = R.facing || 1;
    // and with what he left unfinished (takeUpKept): a groom on the side sit; a draft beside his sheet (none in reach of
    // the floor: none to go on with, as on the card); the beret askew facing you, put right first
    const K = R.activity;
    S.resume = K && K.kind === 'groom' && C['ss-groom'] ? K : K && K.kind === 'draft' && sitByPaper() ? K : null;
    S.hatKept = !!R.hat && HAT;
    const hub = S.hatKept ? 'FS' : S.resume ? (S.resume.kind === 'groom' ? 'SS' : 'FS') : R.hub || 'FS';
    S.idle = { spot: floorSpotNear(cat.fx), arrived: true, since: S.simT, relocateAt: S.simT + rr(9000, 14000), napped: hub === 'NAP', lastIdle: null };
    setGoal({ kind: 'idle' });
    cat.goalVer = S.goalVer; cat.act = 'idle';
    if (S.hatKept && !reduced()) return startKeptHat();   // as he was left: the beret tipped, dazed, then he puts it right
    hold(hub, S.resume ? 600 : 900);
    return;
  }
  cat.fx = clamp(V.W * START_X, fl.x0, fl.x1);
  startIdle();
  const p = spotXY(S.idle.spot), s = seg(p.seg); cat.seg = p.seg; cat.fx = p.x; cat.fy = s.y; cat.facing = 1;
  S.idle.arrived = true; S.idle.since = S.simT; S.idle.relocateAt = S.simT + rr(9000, 14000);
  if (S.behavior) rollDraft(S.idle, S.simT - PAPER_FADE_MS);
  cat.goalVer = S.goalVer; cat.act = 'idle'; hold('FS', 900);
}
function advance(dt) {
  S.simT += dt;
  measure();
  if (!ready() || !V.W) return;
  if (!started) startCat();
  if (reduced()) { if (!stillness) { stillness = true; becomeStill(); } settleStill(); S.restHub = restHub(); reducedPose(); return; }
  if (stillness) { stillness = false; wakeFromStill(); }
  pointerRules();
  giftStep();
  fetchStep();
  if (cat.fade) stepFade();
  else if (clip().kind === 'hub' && (cat.goalVer !== S.goalVer || cat.wantReact || kicked())) { cat.acc = 0; decide(clip().hub, cat.clip); }   // on the hub frame: leave at once
  cat.acc += dt; let guard = 0;
  while (!cat.fade && cat.acc >= frameMs() && guard++ < 8) { cat.acc -= frameMs(); const was = cat.clip; stepCat(); if (cat.clip !== was) cat.acc = Math.min(cat.acc, 0); }
  if (cat.hop && cat.hop.phase === 'air') updateAir();
  if (cat.pounce && (cat.pounce.phase === 'air' || cat.pounce.phase === 'touched')) updatePounce();
  updateBall(dt);
  updatePlane(dt);
  if (cat.wall && cat.wall.drop && cat.wall.drop.air) updateDrop();
  if (cat.seg && !cat.fade) { const s = seg(cat.seg); if (s) cat.fy = s.y; }
}
// the work area or his size changed (Dock, display, the size setting): everything keeps its place along the floor (as a
// share of its width); off the floor (the wall, the bar, mid-air) he lets go and sits on the floor where he was
function resize(W, H, size, dpr = 1) {
  const oldW = V.W, f = oldW > 0 ? W / oldW : 1;
  V.W = W; V.H = H; V.dpr = dpr; if (size > 0) { S.size = size; V.k = kOf(size); }
  if (oldW > 0 && W !== oldW) {
    if (T.box) T.box.x *= f;
    if (boxDrag) boxDrag.from *= f;   // in the hand: where it was kept moves with the floor too (Terra #339)
    if (S.restore) S.restore.x *= f;  // read but not started yet: the pose he will start in
    if (ball) ball.x *= f; if (oldBall) oldBall.x *= f;
    for (const Q of [plane, oldPlane]) if (Q) { Q.x *= f; Q.rest *= f; }
    for (const P of [paper, oldPaper]) if (P && Number.isFinite(P.nx)) P.nx *= f;
    if (Number.isFinite(cat.fx)) cat.fx *= f;
    if (cat.leap) cat.leap.x0 *= f;   // mid-leap: where he sprang from, with him
  }
  if (T.box) { const w = BOX_W * S.size, lo = w / 2 + 4, hi = Math.max(lo, V.W - w / 2 - 4); T.box.x = clamp(T.box.x, lo, hi); if (boxDrag) boxDrag.from = clamp(boxDrag.from, lo, hi); }
  if (boxDrag) boxDrag.grab = T.box.x - S.ptr.x;   // the hand goes on from where it is, no jump
  if (plane && (plane.phase === 'fly' || plane.phase === 'slide')) Object.assign(plane, { phase: 'rest', x: plane.rest, h: 0, pitch: 0, v: 0, fly: null, landedAt: -1e9 });   // in the air: it is down
  // in his paws mid-leap it stays there (Terra #339: put down at once, he went on leaping with nothing in his paws)
  if (plane && plane.phase === 'held' && !(cat.leap && cat.leap.held)) Object.assign(plane, { phase: 'caught', h: 0, pitch: 0, held: null, landedAt: -1e9 });
  measure();
  if (ball) { if (ball.ceil) ball.h = ballTop(); else ball.h = clamp(ball.h || 0, 0, ballTop()); }   // up top it stays up top
  if (!started) return;
  if (cat.wall || cat.hop || cat.pounce || cat.fade || !seg(cat.seg)) {
    const fl = seg('floorL');
    Object.assign(cat, { wall: null, hop: null, pounce: null, fade: null, bridge: null, rev: false, back: false, alpha: 1, seg: 'floorL', fy: fl.y, path: null, walk: null, play: null, exitRun: null });
    hold('FS', 800);
  }
  const s = seg(cat.seg), fx = clamp(cat.fx, s.x0, s.x1); if (cat.leap) cat.leap.x0 += fx - cat.fx; cat.fx = fx; cat.fy = s.y;
  if (plane && plane.phase === 'held' && cat.leap && cat.leap.held) holdPlane();
  S.goalVer++;   // plan again on the new ground
}

// ---------------------------------------------------------------- your pointer (the body window forwards every move)
// A press on him is your hand (pointerRules: held or stroked, petting or the beret); a short one is a click, which the
// engine answers with the companion menu. A press on his box (when canMoveBox says its new place will be kept) drags it
// along the floor.
let boxDrag = null;   // { grab: the box centre's offset from the hand, from: where it was }
let canMoveBox = () => true;
function boxHit(x, y) {
  const b = boxGeom(); if (!b || !boxFree() || !canMoveBox()) return false;
  return x >= b.x0 && x <= b.x1 && y >= b.top - 0.07 * S.size && y <= b.bottom;
}
// never while he is on it or on his way up to it
const boxFree = () => !!T.box && cat.seg !== 'box' && !(cat.hop && cat.hop.to === 'box') && !(S.idle && S.idle.spot && S.idle.spot.seg === 'box' && !S.idle.arrived);
function pointerMove(x, y) {
  const p = S.ptr, t = now();
  if (Math.hypot(x - p.x, y - p.y) > 2) p.restSince = t;
  p.x = x; p.y = y; p.at = t;
  p.hist.push([x, y, t]); while (p.hist.length > 1 && t - p.hist[0][2] > 400) p.hist.shift();
  if (ball && ball.held) { holdBall(x, y); return; }
  if (boxDrag) { dragBox(x); return; }
  // a fast sideways swipe in front of him (the ball's lure): once per burst of speed
  if (!p.down && ready() && started && BALL) {
    const w = p.hist.filter(q => t - q[2] < 120), a = w[0], b = w[w.length - 1], dt = a && b && b !== a ? (b[2] - a[2]) / 1000 : 0;
    const vx = dt ? (b[0] - a[0]) / dt : 0, vy = dt ? (b[1] - a[1]) / dt : 0, sp = Math.hypot(vx, vy);
    if (sp > LURE_SPEED && !p.fast) { p.fast = true; p.lure = { x, y, vx, vy, t }; } else if (sp < 0.6 * LURE_SPEED) p.fast = false;
  }
  if (p.down && Math.hypot(x - p.down.x, y - p.down.y) > 6) p.down.moved = true;
  if (!p.down && ready() && started) strokeTrack(x, y, t);
}
/** 'ball' (taking his ball), 'cat' (your hand on him), 'box' (taking his box) or null (not his: the press is the desktop's). */
function pointerDown(x, y) {
  if (boxDrag) { T.box.x = boxDrag.from; boxDrag = null; measure(); }   // a new press: the hand that held the box let go of nothing
  if (ball && ball.held) throwBall(true);   // likewise the ball: the old hand let go of it, it drops
  pointerMove(x, y);
  if (!ready() || !started) return null;
  if (ballHit(x, y)) { takeBall(x, y); return 'ball'; }   // before him: it is small, and may lie at his paws
  if (catHit(x, y)) { S.ptr.down = { x, y, t: now(), moved: false, pet: false }; return 'cat'; }
  if (boxHit(x, y)) { boxDrag = { grab: T.box.x - x, from: T.box.x }; return 'box'; }
  return null;
}
/** 'click' (a short press on him: a call), 'box' (the box was let go somewhere new), 'ball' (thrown) or null. */
function pointerUp() {
  if (ball && ball.held) { throwBall(false); return 'ball'; }
  if (boxDrag) return releaseBox() ? 'box' : null;
  const d = S.ptr.down; S.ptr.down = null; if (!d) return null;
  if (d.pet) { if (cat.wantReact === 'pet') cat.wantReact = null; return null; }   // he notices on his next frame and plays it back
  if (d.moved) return null;   // a press that moved along him is a stroke, never a call (even mid-turn, before it could be a pet)
  return 'click';
}
/** Lets go of a box in the hand where it stands (as a release); true when that is somewhere new. */
function releaseBox() {
  if (!boxDrag) return false;
  const moved = Math.abs(T.box.x - boxDrag.from) > 0.5; boxDrag = null; S.goalVer++;
  if (moved) underBox();
  return moved;
}
function pointerCancel() {
  if (ball && ball.held) throwBall(true);   // the hand is gone: it drops from where it was
  if (boxDrag) { T.box.x = boxDrag.from; boxDrag = null; measure(); }
  S.ptr.down = null; if (cat.wantReact === 'pet') cat.wantReact = null;
}
function dragBox(x) {
  const w = BOX_W * S.size; T.box.x = clamp(x + boxDrag.grab, w / 2 + 4, Math.max(w / 2 + 4, V.W - w / 2 - 4)); measure();
}
// the box put down on his ball or his plane: it is gone (fading out); a drag let go of or cancelled changes nothing
function underBox() {
  if (ball && !ball.v && !ball.air && !ball.held && !ball.ceil && !ballFits(ball.x)) { oldBall = { ...ball, v: 0, gone: S.simT }; ball = null; }
  if (plane && plane.phase !== 'fly' && !planeFits(plane.x)) { oldPlane = { ...plane, v: 0, gone: S.simT }; plane = null; }
}

// ---------------------------------------------------------------- the scene the Host keeps (engine.mjs maps it onto the
// snapshot): where he rests and in which pose, his sheet, his ball, his box; positions as shares of the floor's width
const share = x => Math.round(clamp(x / (V.W || 1), 0, 1) * 1e4) / 1e4;
function sceneState() {
  const P = paper && Number.isFinite(paper.nx) ? paper : null;
  // not started yet (his atlases still loading): the pose he will start in, the kept one or the first (Terra #339: a flush
  // then saved the stand-in he waits in, at the edge, over the kept pose)
  const R = !started ? S.restore || { x: V.W * START_X, facing: 1, hub: 'FS' } : null;
  return {
    x: share(R ? R.x : Number.isFinite(cat.fx) ? cat.fx : V.W / 2), facing: (R ? R.facing : cat.facing) < 0 ? -1 : 1, hub: R ? R.hub || 'FS' : restHub(),
    paper: P ? { x: share(P.nx), side: P.side, key: FLOOR_SPOTS.has(P.key) ? P.key : 'here' } : null,
    ball: ball ? { x: share(ball.x), h: ball.ceil ? 1 : Math.round(clamp((ball.h || 0) / (ballTop() || 1), 0, 1) * 1e4) / 1e4, ceil: !!ball.ceil } : null,   // in the air: it falls when the scene comes back
    box: T.box ? { x: share(boxDrag ? boxDrag.from : T.box.x) } : null,   // in your hand: where it was put down
    hat: R ? !!R.hat : hatAskew(),
    activity: R ? (R.activity ? { ...R.activity } : null) : activityNow(),
    lastSolo: S.lastSolo,
  };
}
const isShare = v => Number.isFinite(v) && v >= 0 && v <= 1;
/** Puts him into a kept scene: he sits where he was, in that pose; his things lie where they were. */
function restoreScene(sc) {
  paper = oldPaper = null; ball = oldBall = null; plane = oldPlane = null; T.box = null; gift = null; S.fetch = null;
  if (sc && sc.box && isShare(sc.box.x)) { const w = BOX_W * S.size; T.box = { x: clamp(sc.box.x * V.W, w / 2 + 4, Math.max(w / 2 + 4, V.W - w / 2 - 4)), born: -1e9 }; }   // on screen
  if (sc && sc.paper && isShare(sc.paper.x)) {
    // the card's sheet (no side): its centre, the side it lies on a matter of where he sits to study it. A draft, as the
    // card sat him by it: the way he faces first (sitByPaper turns it round if that seat is off the floor; Terra #339:
    // chasing a ball past it by the left wall, he was saved on its far side); else on the side of him it lies on. This
    // engine's: its near edge and side
    const card = sc.paper.side !== -1 && sc.paper.side !== 1, at = sc.paper.x * V.W, facing = sc.facing < 0 ? -1 : 1;
    const drafting = sc.activity && sc.activity.kind === 'draft';
    const side = !card ? sc.paper.side : drafting ? facing : Math.sign(at - (isShare(sc.x) ? sc.x * V.W : V.W * START_X)) || facing;
    paper = { key: sc.paper.key === 'here' || FLOOR_SPOTS.has(sc.paper.key) ? sc.paper.key : 'here', seg: 'floorL', nx: card ? at - side * paperW() / 2 : at, side, born: -1e9 };
  }
  if (sc && sc.ball && isShare(sc.ball.x) && BALL) {
    const ceil = sc.ball.ceil === true, h = ceil ? ballTop() : isShare(sc.ball.h) ? sc.ball.h * ballTop() : 0;
    ball = { seg: 'floorL', x: sc.ball.x * V.W, rot: 0, v: 0, a: 0, dir: 0, born: -1e9, h, vx: 0, vh: 0, air: !ceil && h > 0.5, held: false, ceil };
    if (ceil) { const t0 = seg('top'); if (t0) ball.x = clamp(ball.x, t0.x0 + 0.6 * S.size, t0.x1 - 0.6 * S.size); wantFetch(); }
  }
  const hub = sc && ['FS', 'SS', 'LOAF', 'NAP'].includes(sc.hub) ? sc.hub : 'FS';
  const K = sc && sc.activity, kind = K && (K.kind === 'draft' || K.kind === 'groom') ? K.kind : null;
  S.restore = { x: sc && isShare(sc.x) ? sc.x * V.W : V.W * START_X, facing: sc && sc.facing < 0 ? -1 : 1, hub,
    hat: !!(sc && sc.hat === true), activity: kind ? { kind, frame: Number.isInteger(K.frame) && K.frame >= 0 ? K.frame : 0 } : null };
  S.lastSolo = sc && SOLOS.has(sc.lastSolo) ? sc.lastSolo : null; S.resume = null; S.hatKept = false;
  resetCat();
}
const SOLOS = new Set(['draft', 'groom', 'hide']);   // the card's too: 'hide' (in its box) is kept as it was
/** A new scene: he starts afresh where a newly opened body starts, with nothing of his lying about. */
function resetScene() { paper = oldPaper = null; ball = oldBall = null; plane = oldPlane = null; T.box = null; gift = null; S.restore = null; S.fetch = null; S.resume = null; S.hatKept = false; S.lastSolo = null; resetCat(); }
function resetCat() {
  Object.assign(cat, { clip: 'hub-FS', i: 0, acc: 0, loops: 0, facing: 1, last: '', fix: null, fixAt: 0, seg: 'floorL', fx: 80, fy: 0, path: null, walk: null, fade: null,
    exitRun: null, holdMs: 800, alpha: 1, act: 'idle', wall: null, rev: false, hop: null, bridge: null, react: null, wantReact: null, draft: null, xa: null, play: null, pounce: null, back: false });
  hearts.length = 0; boxDrag = null; S.ptr.down = null; S.idle = null; started = false;
  if (V.W) measure();
}

return {
  WD, C, S, V, T, cat, atlases, hearts,
  advance, render, renderKey, resize, measure,
  ballRect: () => { if (!ball || !BALL || !ready() || !started) return null; const L = seg('floorL'), r = ballR() + 6; return L ? { x: ball.x - r, y: L.y - (ball.h || 0) - ballR() - r, w: 2 * r, h: 2 * r } : null; },
  ready: () => ready() && started, catRect, catHit, settled, restHub, boxGeom, boxHit, boxHeld: () => !!boxDrag,
  pointerMove, pointerDown, pointerUp, pointerCancel, releaseBox,
  giveBall, giveDraft, giveBox, givePlane,
  sceneState, restoreScene, resetScene,
  // off: no moving on, and what this stint was going to hold (his sheet, the ball, settling in, a groom) is dropped unless
  // it is already under way; turned back on, the next resting place rolls its own
  setBehavior(on) { S.behavior = !!on; if (!on && S.idle) Object.assign(S.idle, { relocateAt: Infinity, trip: null, draft: false, ball: false, settle: false, groom: false }); },
  setCanMoveBox(fn) { canMoveBox = fn; },
  // what he is doing, for the scene watch and for tests
  info: () => ({
    clip: cat.clip, kind: clip().kind, i: cat.i, seg: cat.seg, fx: Math.round(cat.fx), fy: Math.round(cat.fy), facing: cat.facing,
    act: cat.act, settled: started && settled(), hub: restHub(), goal: S.goal.kind, idleSpot: S.idle && S.idle.spot ? S.idle.spot.key : null,
    wall: cat.wall ? { side: cat.wall.side, to: cat.wall.to } : null, play: cat.play ? cat.play.mode + ':' + cat.play.phase : null,
    react: cat.react ? cat.react.why : null, draft: !!cat.draft, gift: gift ? gift.kind : null,
    plane: plane ? { x: Math.round(plane.x), h: Math.round(plane.h), phase: plane.phase, nd: plane.nd, high: !!(plane.fly && plane.fly.high) } : null,
    paper: paper ? Math.round(paper.nx) : null, sheet: paper && Number.isFinite(paper.nx) ? (r => [Math.round(r.x), Math.round(r.x + r.w)])(paperRect(paper.nx, paper.side, 0)) : null, ball: ball ? { x: Math.round(ball.x), v: Math.round(ball.v), h: Math.round(ball.h || 0), air: !!ball.air, held: !!ball.held, ceil: !!ball.ceil } : null, box: T.box ? Math.round(T.box.x) : null,
    simT: Math.round(S.simT), size: S.size, k: +V.k.toFixed(4),
  }),
  motion: () => ({ exits: S.exitLog.slice(), jumps: S.jumps.slice(), walks: S.walks.slice(), climbs: S.climbs.slice(), drops: S.drops.slice(), drafts: S.drafts.slice(), extras: S.extras.slice(), plays: S.plays.slice(), rolls: S.rolls.slice(), pounces: S.pounces.slice(), catches: S.catches.slice(), throws: S.throws.slice(), fetches: S.fetches.slice(), idleLoops: S.idleLoops }),
  // test hooks: start a trip, the draft or an extra clip now, as the page's journey tests did
  wallTrip: side => wallTripNow(side),
  draftNext: (on = true, studyMs) => { if (!DRAFT) return false; draftNextStint = !!on; studyMsNext = studyMs != null ? studyMs : null; return true; },
  extrasNext: flags => { extrasNext = flags || null; return true; },
  planeState: () => plane,   // the live plane (a test may set it sliding)
  ballState: () => ball,     // the live ball (a test may put it somewhere)
  walkTo: x => { measure(); const fl = seg(cat.seg); if (!fl) return false; goIdleAt({ key: 'forced', seg: cat.seg, off: x - fl.x0 }); return true; },
  hatZone: () => { if (!HAT) return null; const z = C['fs-hat'].hatZone, X = v => cat.fx + (v - REFX) * cat.facing * V.k, Y = v => cat.fy + (v - GROUND) * V.k;
    return { x0: Math.min(X(z[0]), X(z[2])), x1: Math.max(X(z[0]), X(z[2])), y0: Y(z[1]), y1: Y(z[3]) }; },
  segs: () => T.list.map(q => ({ ...q })),
};
}
