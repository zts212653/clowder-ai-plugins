import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VERSION = "0.4.1";
export const DATA_DIR = process.env.CLOWDER_DOT_HOME || path.join(os.homedir(), ".clowder-dot");
export const SOCKET = path.join(DATA_DIR, "control.sock");
export const DISABLED = path.join(DATA_DIR, "disabled"); // exists while the plugin is disabled
export const MCP_PORT = Number(process.env.CLOWDER_DOT_MCP_PORT || 3047); // the only port a tunnel may point at
export const SETUP_PORT = Number(process.env.CLOWDER_DOT_SETUP_PORT || 3048); // this computer only
const PAIRING_MS = 30 * 60_000;
const FILE = path.join(DATA_DIR, "state.json");

export const secret = () => crypto.randomBytes(32).toString("base64url");

export function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const digest = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

export function loadState() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(DATA_DIR, 0o700);
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`${FILE} 无法读取：${error.message}`);
  }
  const state = { token: secret(), publicUrl: "", pairing: null, subscription: null, lastReplyAt: null };
  saveState(state);
  return state;
}

/** A public address is the first thing a person gives it on the way to connecting it. */
export const inUse = () => fs.existsSync(FILE) && Boolean(loadState().publicUrl);

export function saveState(state) {
  const temp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temp, FILE);
}

/** Reuse a pairing that still has time on it, so reopening the page never breaks a copied message. */
export function ensurePairing(state, now = Date.now()) {
  if (!state.pairing || state.pairing.expiresAt <= now + 60_000) {
    state.pairing = { attemptId: crypto.randomUUID(), code: secret(), expiresAt: now + PAIRING_MS };
    saveState(state);
  }
  return state.pairing;
}

export function isConnected(state, now = Date.now()) {
  const sub = state.subscription;
  return Boolean(sub && (sub.expiresAt === null || sub.expiresAt > now));
}

export function normalizePublicUrl(raw) {
  const url = new URL(String(raw).trim());
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("公网地址需要是不带参数的 https:// 地址");
  }
  if (url.pathname === "/") url.pathname = "/mcp";
  if (url.pathname !== "/mcp") throw new Error("公网地址的路径只能是 /mcp");
  return url.href;
}
