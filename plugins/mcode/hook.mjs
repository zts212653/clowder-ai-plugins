#!/usr/bin/env node
// MiniMax Code (mcode) 插件 Hook：resolve_launch / check_auth / probe_quota / fetch_usage。
// 安全：只读 ~/.minimax 登录态，令牌仅作为 Authorization 头发往 MiniMax 官方域名，绝不写日志、返回值或磁盘。
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ORIGINS = { cn: "https://www.minimaxi.com", en: "https://platform.minimax.io" };
const REMAINS_PATH = "/v1/api/openplatform/coding_plan/remains";
const WEEK_SECONDS = 7 * 24 * 3600;
const FIVE_HOURS_SECONDS = 5 * 3600;
const TOKEN_SKEW_MS = 60_000;
const FETCH_TIMEOUT_MS = 8000;

function expandHome(p) {
  const s = String(p || "");
  return s === "~" || s.startsWith("~/") ? path.join(os.homedir(), s.slice(1)) : s;
}

function minimaxDir(configDir) {
  return configDir ? expandHome(configDir) : path.join(os.homedir(), ".minimax");
}

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** 读取共享登录态：返回 { region, token, expiresAtMs }，未登录返回 null；过期也返回（expired 由调用方判断）。 */
function readLogin(configDir) {
  const base = path.join(minimaxDir(configDir), "auth", "prod");
  let regions = [];
  try {
    regions = fs.readdirSync(base).sort();
  } catch {
    return null;
  }
  let expired = null;
  for (const region of regions) {
    const doc = readJSON(path.join(base, region, "mcode-public", "auth.json"));
    for (const rec of Object.values(doc?.records || {})) {
      const token = String(rec?.accessToken || "").trim();
      if (!token) continue;
      const expiresAtMs = Number(rec.expiresAtMs) || 0;
      const login = { region, token, expiresAtMs, epoch: rec.loginEpoch };
      if (expiresAtMs > Date.now() + TOKEN_SKEW_MS) return login;
      expired = expired || login;
    }
  }
  return expired;
}

// loginEpoch is stable across token refreshes, not across a new sign-in.
// The cache contains no verified account ID; never guess one or copy credentials.
function loginIdentity(login) {
  if (typeof login?.epoch !== "string" || !login.epoch.trim()) return "";
  const key = createHash("sha256").update(JSON.stringify([login.region, login.epoch])).digest("hex");
  return "mcode-login-" + key.slice(0, 24);
}

function readLive(configDir) {
  const login = readLogin(configDir);
  const user = loginIdentity(login);
  if (!user) return { accounts: [] };
  return {
    accounts: [{ user, alias: `MiniMax (${login.region})` }],
    activeId: user,
  };
}

function hasCustomConfig(configDir) {
  try {
    return fs.statSync(path.join(minimaxDir(configDir), "config.yaml")).size > 0;
  } catch {
    return false;
  }
}

// ---- resolve_launch ----

/** mcode 全局包根目录（binPath 解析软链后的 cli.js 所在目录）。 */
function packageRoot(binPath) {
  if (!binPath) return "";
  try {
    const real = fs.realpathSync(binPath);
    const dir = path.dirname(real);
    return fs.existsSync(path.join(dir, "cli.js")) ? dir : "";
  } catch {
    return "";
  }
}

function nodeCandidates() {
  const home = os.homedir();
  const out = [process.execPath];
  const add = (p) => p && out.push(p);
  for (const entry of String(process.env.PATH || "").split(path.delimiter)) {
    if (entry) add(path.join(entry, process.platform === "win32" ? "node.exe" : "node"));
  }
  if (process.platform !== "win32") {
    for (const root of ["/opt/homebrew/opt", "/usr/local/opt"]) {
      try {
        for (const name of fs.readdirSync(root).filter((n) => /^node@\d+$/.test(n)).sort().reverse()) {
          add(path.join(root, name, "bin", "node"));
        }
      } catch {
        // ignore
      }
    }
    for (const root of [path.join(home, ".nvm", "versions", "node"), path.join(home, ".local", "share", "fnm", "node-versions")]) {
      try {
        for (const v of fs.readdirSync(root).sort().reverse()) {
          add(path.join(root, v, "bin", "node"));
          add(path.join(root, v, "installation", "bin", "node"));
        }
      } catch {
        // ignore
      }
    }
    add(path.join(home, ".volta", "bin", "node"));
  }
  return [...new Set(out)].filter((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/** 该 node 能否加载 mcode 自带的 better-sqlite3（原生模块 ABI 必须与 node 匹配）。 */
function nodeLoadsSqlite(nodeBin, pkgDir) {
  const probe = `require("module").createRequire(${JSON.stringify(path.join(pkgDir, "cli.js"))})("better-sqlite3");new (require("module").createRequire(${JSON.stringify(path.join(pkgDir, "cli.js"))})("better-sqlite3"))(":memory:").close()`;
  const res = spawnSync(nodeBin, ["-e", probe], { timeout: 8000, stdio: "ignore" });
  return res.status === 0;
}

function resolveLaunch(req) {
  const pkgDir = packageRoot(req.binPath);
  if (pkgDir && fs.existsSync(path.join(pkgDir, "node_modules", "better-sqlite3"))) {
    for (const nodeBin of nodeCandidates()) {
      if (nodeLoadsSqlite(nodeBin, pkgDir)) {
        return { binary: nodeBin, args: [path.join(pkgDir, "cli.js"), "acp"] };
      }
    }
  }
  // 探测不到时回退到清单默认（mcode acp），由宿主解析 binary。
  return { binary: req.binPath || "mcode", args: ["acp"] };
}

// ---- check_auth ----

function checkAuth(req) {
  const login = readLogin(req.configDir);
  if (login && login.expiresAtMs > Date.now() + TOKEN_SKEW_MS) {
    return { state: "logged_in", account: `MiniMax (${login.region})` };
  }
  if (hasCustomConfig(req.configDir)) {
    return {
      state: "logged_in",
      account: "mcode provider",
      detail: login ? "MiniMax 官方登录态已过期（自定义服务商仍可用），官方额度请运行 mcode login" : "",
    };
  }
  return { state: "logged_out", detail: login ? "MiniMax 登录已过期，请运行 mcode login" : "未登录，请运行 mcode login" };
}

// ---- 额度 ----

function windowFrom(entry, kind) {
  const prefix = `current_${kind}`;
  const resetMs = Number(entry[kind === "interval" ? "remains_time" : "weekly_remains_time"]) || 0;
  const w = {
    name: kind === "interval" ? "5 小时" : "每周",
    spanSeconds: kind === "interval" ? FIVE_HOURS_SECONDS : WEEK_SECONDS,
  };
  if (resetMs > 0) w.resetsAt = new Date(Date.now() + resetMs).toISOString();
  if (entry[`${prefix}_status`] === 3) return { ...w, usedPercent: 0, display: "不限量" };
  let remaining = entry[`${prefix}_remaining_percent`];
  if (typeof remaining !== "number") {
    const total = entry[`${prefix}_total_count`];
    const left = entry[`${prefix}_usage_count`]; // 旧协议：usage_count 是剩余量
    if (typeof total === "number" && total > 0 && typeof left === "number") remaining = (left / total) * 100;
  }
  if (typeof remaining !== "number") return null;
  const used = Math.max(0, Math.min(100, 100 - remaining));
  return { ...w, usedPercent: Math.round(used * 10) / 10 };
}

async function readQuota(login) {
  const nowIso = new Date().toISOString();
  if (!login) return { windows: [], readAt: nowIso, error: "尚未登录 MiniMax 账号，请运行 mcode login" };
  if (login.expiresAtMs <= Date.now() + TOKEN_SKEW_MS) {
    return { windows: [], readAt: nowIso, error: "MiniMax 登录已过期，请运行 mcode login（或重开 MiniMax Code 桌面端）续期" };
  }
  const origin = ORIGINS[login.region];
  if (!origin) return { windows: [], readAt: nowIso, error: `未知的 MiniMax 登录区域：${login.region || "unknown"}` };
  let body;
  try {
    const res = await fetch(`${origin}${REMAINS_PATH}`, {
      headers: { Authorization: `Bearer ${login.token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { windows: [], readAt: nowIso, error: `额度接口 HTTP ${res.status}` };
    body = await res.json();
  } catch (e) {
    return { windows: [], readAt: nowIso, error: `额度接口不可用：${e?.name || "error"}` };
  }
  const code = body?.base_resp?.status_code;
  if (code !== undefined && code !== 0) {
    return { windows: [], readAt: nowIso, error: `额度接口返回 ${code}：${body?.base_resp?.status_msg || "unknown"}` };
  }
  const items = Array.isArray(body?.model_remains) ? body.model_remains : [];
  const primary = items.find((i) => i?.model_name === "general") || items[0];
  if (!primary) return { windows: [], readAt: nowIso, error: "未返回额度数据（可能未订阅 Token Plan）" };
  const windows = [windowFrom(primary, "interval"), windowFrom(primary, "weekly")].filter(Boolean);
  return { windows, readAt: nowIso, ...(windows.length ? {} : { error: "额度窗口为空" }) };
}

async function handle(req) {
  switch (req.action) {
    case "resolve_launch":
      return resolveLaunch(req);
    case "check_auth":
      return checkAuth(req);
    case "read_live":
      return readLive(req.configDir);
    case "probe_quota": {
      const login = readLogin(req.configDir);
      const user = loginIdentity(login);
      if (req.payload?.isActive !== true || !user || req.payload?.account?.user !== user) {
        return { quota: { windows: [], error: "当前登录无法核对该记录，额度未知" }, markLapsed: false };
      }
      return { quota: await readQuota(login), markLapsed: false };
    }
    case "fetch_usage": {
      const login = readLogin(req.configDir);
      const quota = await readQuota(login);
      return {
        provider: "mcode",
        name: "MiniMax",
        ...(login ? { account: `MiniMax (${login.region})` } : {}),
        ...quota,
      };
    }
    default:
      throw new Error(`unsupported action: ${req.action}`);
  }
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  const result = await handle(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message || e) }) + "\n");
  process.exitCode = 1;
}
