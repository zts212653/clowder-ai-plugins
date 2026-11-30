import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before } from 'node:test';
import { chromium } from 'playwright';

// The Host's static-surface policy (cat-cafe static-surface-server.ts), so the built page proves it
// needs no inline script, no network and no workers, and that its atlases load as package images.
const HOST_POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'none'", "worker-src 'none'", "child-src 'none'", "object-src 'none'",
  "base-uri 'none'", "form-action 'none'", "media-src 'self' blob:", "frame-ancestors 'none'",
].join('; ');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webp': 'image/webp',
};
// A fixed extracted package can use the same browser checks as the locally built renderer.
const root = resolve(process.env.COMPANION_BROWSER_RENDERER ?? fileURLToPath(new URL('../renderer/', import.meta.url)));
export const AREA = { width: 1440, height: 860 };

let browser;
let server;
let origin;

before(async () => {
  server = createServer(async (req, res) => {
    const file = resolve(root, `.${decodeURIComponent(new URL(req.url, 'http://localhost').pathname)}`);
    if (!file.startsWith(root + sep) || !MIME[extname(file)]) { res.writeHead(404).end(); return; }
    try {
      const content = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)], 'Content-Security-Policy': HOST_POLICY, 'Cache-Control': 'no-store' });
      res.end(content);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await new Promise(done => server.close(done));
});

/** The Host stand-in lives in the page like the preload: it records commands and pushes events. */
function installFakeHost({ read, deferRead }) {
  window.__sent = [];
  window.__draws = 0;
  window.__frames = 0;
  window.__violations = [];
  window.__clips = [];
  const listeners = new Set();
  const clear = CanvasRenderingContext2D.prototype.clearRect;
  CanvasRenderingContext2D.prototype.clearRect = function (...args) { window.__draws++; return clear.apply(this, args); };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = callback => raf(time => { window.__frames++; callback(time); });
  document.addEventListener('securitypolicyviolation', event => window.__violations.push(event.violatedDirective));
  window.clowderCompanion = {
    async request(command) {
      window.__sent.push(JSON.parse(JSON.stringify(command)));
      if (command.kind !== 'scene.get') return { kind: 'ok' };
      return deferRead ? new Promise(resolve => { window.__finishRead = resolve; }) : read;
    },
    subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback); },
  };
  window.__emit = event => { for (const callback of listeners) callback(event); };
  // the clip sequence, as the card's eval harness read it from window.__xxCat
  setInterval(() => {
    const clip = window.__xxCat?.().clip;
    if (clip && window.__clips.at(-1) !== clip) window.__clips.push(clip);
  }, 15);
}

export async function openBody(read, viewport = AREA, { deferRead = false, hasTouch = false } = {}) {
  const page = await browser.newPage({ viewport, hasTouch });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(installFakeHost, { read, deferRead });
  await page.goto(`${origin}/body.html`);
  // drawn and clickable once the front-sit atlas is in: the cat and his paper ball (this fake Host names no sceneFields, so
  // the box stays put and out of the region; the box test below announces it)
  await page.waitForFunction(() => window.__xxCat?.().full && window.__sent.some(command => command.kind === 'body.hit' && command.rects.length === 2));
  const sent = kind => page.evaluate(name => window.__sent.filter(command => command.kind === name), kind);
  const cat = () => page.evaluate(() => window.__xxCat());
  const region = async () => {
    const [body, ball] = (await sent('body.hit')).at(-1).rects;
    return { body, ball, center: rect => [rect.x + rect.width / 2, rect.y + rect.height / 2] };
  };
  return { page, errors, sent, cat, region };
}
