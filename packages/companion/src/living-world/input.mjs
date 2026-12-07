// F336 Phase C: your pointer is the hand (ported from the card engine). On the desktop a press on empty space is you
// clicking your own desktop, so only a press on the paper ball picks it up (the card picked it up from anywhere);
// petting, the beret, sniffing, the fast hand and finding him in the box stay as in the card. A press on the box, where
// neither the ball nor he is, picks the box up and slides it along the floor (Landy 11-28 #003454).
import { MAXLEAP, PETBACK } from './constants.mjs';

export function installInput(e) {
  const { WD, K, cat, ball, box, ptr, view: v } = e;
  const { BR, HAT, REACH } = K;

  // A quick click on him is a call, as on the ball: it opens the menu (chat, call, ...). Holding him is petting him
  // (Landy 11-28 #003451: 「点它也呼唤不出任何的跟它沟通」). The press still starts the rua at once, so petting feels
  // the same; a release this soon and this still ends it as a call instead.
  const CLICK_MS = 250, CLICK_SLOP = 8;   // ms; window px the hand may wander and still be a click
  const press = { at: -1e9, x: 0, y: 0, moved: 0, took: null };
  function pointerMove(x, y) {
    ptr.x = x; ptr.y = y; ptr.at = e.now(); ptr.hist.push([x, y, ptr.at]); if (ptr.hist.length > 8) ptr.hist.shift();
    if (press.took) press.moved = Math.max(press.moved, Math.hypot(x - press.x, y - press.y));
    if (box.held) e.dragBox(x);
    if (cat.lure && (/^fs-to-crouch/.test(cat.clip) || cat.clip === 'crouch-wait') && e.fastSweep()) {
      const lw = e.worldPtr();
      if (lw && lw[1] < 260) {
        if ((lw[0] - cat.x) * cat.facing > 0 && Math.abs(lw[0] - cat.x) < REACH + MAXLEAP + 60) cat.lure.next = { x: lw[0], at: ptr.at };
        else cat.lure.at = ptr.at;
      }
    }
  }
  /** The ball under a window point: the drawn ball, a little generous so a small target is easy to take. */
  function ballHit(x, y) {
    if (!e.atlases[WD.frames[WD.ball][6] || 0]) return false;
    return Math.hypot(x - ball.x * v.k, y - (v.floorY - ball.h * v.k)) <= ballRadius();
  }
  function ballRadius() { return Math.max(BR * v.k * 1.25, 10); }
  function pickUp() { ball.held = true; ball.pin = false; ball.ceil = false; ball.sqTo = 0; ball.fresh = false; return 'ball'; }
  /** A primary press. Returns what it took ('found' | 'hat' | 'pet' | 'ball' | 'box'), or null for a press on nothing of his. */
  function pointerDown(x, y) {
    pointerCancel();   // a new press cannot commit a previous drag whose release never reached this window
    Object.assign(press, { at: e.now(), x, y, moved: 0 });
    press.took = take(x, y);
    return press.took;
  }
  function take(x, y) {
    ptr.x = x; ptr.y = y; ptr.at = e.now(); ptr.hist = [[x, y, ptr.at]]; ptr.down = true; cat.soloN = 0;
    if (cat.hide && cat.hide.phase !== 'go') {
      if (e.findAt(x, y)) { ptr.down = false; return 'found'; }
      if (cat.hide.phase !== 'gone' && cat.hide.phase !== 'peek') { ptr.down = false; return null; }
      if (ballHit(x, y)) return pickUp();   // in the box: no petting through it; a press on the ball picks it up
      ptr.down = false; return null;
    }
    // The ball is the small target and is drawn in front of him: a press on it takes it, even over his body
    // (Landy 11-28 #003451: with the ball under his rump it could not be taken).
    if (ballHit(x, y)) return pickUp();
    if (HAT && (e.canPet() || cat.clip === 'fs-hat') && e.catHit(x, y) && e.headHit(y) && !(cat.clip === 'fs-hat' && cat.i >= HAT.fixFrom)) {
      cat.rub = true;
      if (cat.clip !== 'fs-hat') e.play(WD.clips['sit-settle-in'] ? 'sit-settle-in' : 'fs-hat');
      else if (cat.i >= HAT.tiltHold[0]) cat.i = HAT.rubLoop[0];
      e.say('你在揉他的帽子'); return 'hat';
    }
    if (cat.clip === 'fs-sniff' && e.catHit(x, y)) {
      if (HAT && e.headHit(y)) cat.rubAfterSniff = true; else cat.pet = true;
      e.say(cat.rubAfterSniff ? '你在揉他的帽子' : '你在摸他');
      if (cat.rubAfterSniff) cat.rub = true;
      return cat.rubAfterSniff ? 'hat' : 'pet';
    }
    {
      const pc = e.petClipFor();
      if (pc && e.catHit(x, y)) {
        cat.pet = true;
        if (cat.clip !== pc) { cat.petBack = PETBACK[pc] || 'fs-idle'; cat.petDir = 1; e.play(pc); }
        e.say('你在摸他'); return 'pet';
      }
    }
    // On him while he is busy (walking, on the wall, grooming, daydreaming): nothing starts, but a quick click is still a
    // call (Terra #267 P2). Not while he goes to hide or hides: that game keeps its own presses.
    if (!cat.hide && e.menuHit(x, y)) { ptr.down = false; return 'call'; }
    // the box last: the ball and he are in front of it, busy or not (Terra #267 round 2 P2); while he hides or heads for
    // it, it stays put (boxGrip)
    if (e.boxHit(x, y)) { e.grabBox(x); return 'box'; }
    ptr.down = false; return null;   // the desktop's own click: nothing of his was under it
  }
  // ---- input: hold = carrying the paper ball, release = throw
  /** Returns 'click' when the press was a call on him (the body asks the Host for the menu); otherwise nothing. */
  function pointerUp() {
    const took = press.took;
    const call = (took === 'pet' || took === 'hat' || took === 'call') && e.now() - press.at < CLICK_MS && press.moved < CLICK_SLOP;
    press.took = null;
    if (took === 'call') return call ? 'click' : undefined;   // a press on him that started nothing
    if (box.held) { ptr.down = false; e.dropBox(); return; }
    if (cat.rub) { cat.rub = false; ptr.down = false; return call ? 'click' : undefined; }
    if (cat.pet) { cat.pet = false; ptr.down = false; if (call) return 'click'; e.heartsGo(); return; }
    ptr.down = false;
    if (!ball.held) return;
    ball.held = false;
    const h = ptr.hist, now = e.now(); let vx = 0, vy = 0; const old = h.find(p => now - p[2] < 120);
    if (old && h.length > 1) { const last = h[h.length - 1], dt = Math.max(16, last[2] - old[2]) / 1000; vx = (last[0] - old[0]) / dt / v.k; vy = (last[1] - old[1]) / dt / v.k; }
    ball.vx = Math.max(-1100, Math.min(1100, vx)); ball.vh = Math.max(-900, Math.min(1100, -vy)); ball.fresh = true; ball.relAt = e.now();
    if (ball.h >= v.CEIL - BR * 2.4 && Math.hypot(ball.vx, ball.vh) < 420) {   // set against the ceiling: it sticks
      ball.ceil = true; ball.h = v.CEIL - BR; ball.vx = 0; ball.vh = 0; ball.sqv = 5;
      ball.x = e.ceilingX(ball.x);   // not into a corner, where only the far wall's paw could reach it
    }
    if (cat.clip === 'nap') ptr.at = e.now();
  }

  /** The gesture ended without a release: no drop, throw or call, and no later release can finish the old press. */
  function pointerCancel() {
    press.took = null;
    e.putBoxBack();
    ptr.down = false;
    ptr.hist = [];
    cat.rub = false;
    cat.pet = false;
    cat.rubAfterSniff = false;
    if (ball.held) { ball.held = false; ball.vx = 0; ball.vh = 0; ball.fresh = false; }
  }

  Object.assign(e, { pointerMove, pointerDown, pointerUp, pointerCancel, ballHit, ballRadius });
}
