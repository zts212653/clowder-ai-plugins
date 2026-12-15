// F336 Phase C: the living body's world, mounted on the body window's full-work-area canvas.
// Seam: `mount(canvas, host, {data, atlasUrls})`. The engine is 小导演 (engine.mjs + brain.mjs, 12-15: Landy 12-08 「直接迁移成
// 我们的猫猫球」; it replaced the 11-16 card engine), run on an engine clock that stops while the window is hidden. Each animation frame steps him, but the canvas is repainted only when what it shows changes; the
// clickable region and the anchor go to the host client, which sends them only when they change. A semantic moment
// (createDirectorWatch) reports the scene at once; a context click on him opens the ordinary companion menu. The owner's 自主活动
// setting arrives as body-preferences and goes to the engine (off: he starts nothing by himself); the scene fields the
// Host stores arrive with body-area and tell the engine whether the box's place is saved (bridge 1.9).
import { createDirectorEngine, createDirectorWatch, DEFAULT_STAND_PX } from './engine.mjs';

/** Engine time: the page clock with the time the window spent hidden taken out. */
export function createEngineClock(performance) {
  let away = 0;
  let pausedAt = null;
  return {
    now: () => (pausedAt ?? performance.now()) - away,
    pause() { pausedAt ??= performance.now(); },
    resume() { if (pausedAt !== null) { away += performance.now() - pausedAt; pausedAt = null; } },
  };
}

function loadImage(view, url) {
  return new Promise((resolve, reject) => {
    const image = new view.Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`living world atlas did not load: ${url}`));
    image.src = url;
  });
}

// Every atlas loads at once: any of them may be needed at the next moment (a gift, your hand, a trip up the wall).
export function mount(canvas, host, { data, atlasUrls, window: view = globalThis.window, standPx = DEFAULT_STAND_PX } = {}) {
  const doc = view.document;
  const clock = createEngineClock(view.performance);
  const hitCanvas = doc.createElement?.('canvas');
  if (hitCanvas) { hitCanvas.width = 9; hitCanvas.height = 9; }
  const motionQuery = view.matchMedia?.('(prefers-reduced-motion: reduce)');
  const engine = createDirectorEngine({
    data, now: clock.now, standPx, hitContext: hitCanvas?.getContext?.('2d', { willReadFrequently: true }) ?? null,
    reducedMotion: () => motionQuery?.matches === true,
  });
  const context = canvas.getContext('2d');
  const watch = createDirectorWatch(engine, () => { void host.sceneChanged(); });
  engine.sceneKept = () => host.mode === 'saved';   // a moved box is kept only while this body's scene is read and saving
  const hidden = () => doc.visibilityState === 'hidden';
  let shownKey;
  let frameId = 0;
  let activePointerId = null;
  let hasScene = false;
  const requested = new Set();

  function releaseCapture(id) {
    if (id !== null && canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
  }
  function cancelPointer() {
    const id = activePointerId;
    activePointerId = null;
    engine.pointerCancel();
    releaseCapture(id);
  }

  function loadAtlas(index) {
    if (requested.has(index)) return;
    requested.add(index);
    loadImage(view, atlasUrls[index]).then(image => {
      engine.atlases[index] = image;
      schedule();
    }, error => view.console?.error?.(error.message));
  }
  function paint(now) {
    if (!context) return;
    const key = engine.renderKey(now);
    if (key === shownKey) return;
    shownKey = key;
    engine.draw(context, now);
  }
  function publish() {
    host.setHitRects(engine.hitRects());
    const anchor = engine.anchorRect();
    if (anchor) host.setAnchor(anchor);
  }
  function frame() {
    frameId = 0;
    const now = clock.now();
    engine.tick(now);
    watch.check();
    paint(now);
    publish();
    schedule();
  }
  function schedule() {
    if (!frameId && !hidden()) frameId = view.requestAnimationFrame(frame);
  }
  // body-area: the window's size and, from a Host that sizes him, how tall he stands; a size the Host has not named
  // keeps the last one (the default before any).
  let area;
  let standHeight = standPx;
  function resize(width, height, stand = standHeight) {
    const dpr = Math.min(2, view.devicePixelRatio || 1);
    if (area && area.width === width && area.height === height && area.stand === stand && area.dpr === dpr) return;
    area = { width, height, stand, dpr };
    standHeight = stand;
    engine.view.dpr = dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    engine.layout(width, height, stand);
    shownKey = undefined;   // resizing the canvas cleared it
    paint(clock.now());
    publish();
  }
  if (hidden()) clock.pause();   // a body window created hidden starts its clock when it is first shown
  doc.addEventListener('visibilitychange', () => {
    if (hidden()) {
      cancelPointer();
      clock.pause();
      if (frameId) view.cancelAnimationFrame(frameId);
      frameId = 0;
    } else {
      clock.resume();
      schedule();
    }
  });

  const at = event => [event.clientX, event.clientY];
  canvas.addEventListener('pointermove', event => {
    if (activePointerId === null || event.pointerId === activePointerId) engine.pointerMove(...at(event));
  });
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0) { if (activePointerId === null) engine.pointerMove(...at(event)); return; }
    const previous = activePointerId;
    activePointerId = event.pointerId; // any late capture loss belongs to the old hand, not this one
    engine.pointerDown(...at(event));
    if (previous !== activePointerId) releaseCapture(previous);
    canvas.setPointerCapture?.(activePointerId);
  });
  // a quick click on him is a call: the Host opens the ordinary menu, as a context click does
  canvas.addEventListener('pointerup', event => {
    if (event.button !== 0 || event.pointerId !== activePointerId) return;
    activePointerId = null;
    const action = engine.pointerUp();
    releaseCapture(event.pointerId);
    if (action === 'click') void host.openMenu();
  });
  const cancel = event => { if (event.pointerId === activePointerId) cancelPointer(); };
  canvas.addEventListener('pointercancel', cancel);
  canvas.addEventListener('lostpointercapture', cancel);
  canvas.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (engine.menuHit(...at(event))) void host.openMenu();
  });

  // Ask for the saved scene first; he is drawn and clickable while the answer is on its way.
  const started = host.start({
    snapshot: () => engine.snapshot(),
    onScene(answer) {
      if (answer.status === 'found') {
        cancelPointer();
        engine.restoreScene(answer.snapshot);
        hasScene = true;
      } else if (answer.status === 'not_found') {
        // A newly opened body is already its first scene: keep play accepted during the initial read (and retries).
        // Once a scene was loaded, an empty read is a new scene and must not inherit the previous one.
        if (hasScene) { cancelPointer(); engine.resetScene(); }
        hasScene = true;
      } else if (hasScene) cancelPointer();
      watch.reset();   // a restored scene is what the archive already holds
    },
    // the Host stopped counting this body's read: a box in the hand goes back at once, with no wait for the next pointer
    // event, so neither the next read's new scene nor its first report can carry the half-way place (Terra #267 round 2 P1)
    onSceneLost: cancelPointer,
    onArea: resize,
    onPreferences({ behaviorEnabled }) { engine.setBehaviorEnabled(behaviorEnabled); },
    onSceneFields(fields) { engine.setSceneFields(fields); },
    // 逗宪宪: a toy from the companion menu
    onGift(kind) { if (engine.give(kind)) schedule(); },
  });
  resize(Math.max(1, view.innerWidth), Math.max(1, view.innerHeight));
  watch.reset();
  atlasUrls.forEach((_, index) => loadAtlas(index));
  view.__xxCat = () => engine.debug();
  schedule();
  return { engine, started, get area() { return { width: engine.view.W, height: engine.view.H }; } };
}
