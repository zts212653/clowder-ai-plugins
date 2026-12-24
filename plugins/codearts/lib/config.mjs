import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeJson } from "./signer.mjs";

export const DEFAULT_CONFIG_DIR_REL = ".codeartsdoer";
export const CONFIG_FILE_NAME = "codearts_cli.json";

export const FALLBACK_MODELS = [
  { id: "huaweicloud-maas/GLM-5.2", label: "GLM-5.2", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/glm-5.3", label: "GLM-5.3", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/glm-5.3-flash", label: "GLM-5.3-Flash", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/kimi-k3", label: "Kimi-K3", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/kimi-k3.1-pro", label: "Kimi-K3.1-Pro", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/openpangu-2.0-flash", label: "OpenPangu-2.0-Flash", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/openpangu-2.0-pro", label: "OpenPangu-2.0-Pro", group: "Huawei Cloud MaaS" },
  { id: "huaweicloud-maas/speed", label: "智速模式", group: "Huawei Cloud MaaS" },
];

export const PRESET_BASE_URLS = {
  deepseek: "https://api.deepseek.com/v1",
  zai: "https://open.bigmodel.cn/api/paas/v4",
  openrouter: "https://openrouter.ai/api/v1",
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  kimi: "https://api.moonshot.cn/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
};

export function shortHash(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 8);
}

export function sanitizeSlug(s) {
  return String(s || "custom")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "custom";
}

export function fileExists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveConfigDir(explicitDir) {
  const fromArg = String(explicitDir || "").trim();
  if (fromArg) return fromArg;
  const fromEnv = String(process.env.KERNEL_CONFIG_DIR || "").trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), DEFAULT_CONFIG_DIR_REL);
}

export function resolveCodeartsConfigPath(configDir) {
  const fromEnv = String(process.env.OPENCODE_CONFIG || "").trim();
  if (fromEnv && !configDir) return fromEnv;
  return path.join(resolveConfigDir(configDir), CONFIG_FILE_NAME);
}

export function resolveAuthFilePath(configDir) {
  if (!configDir) {
    const dataEnv = String(process.env.KERNEL_DATA_DIR || "").trim();
    if (dataEnv) return path.join(dataEnv, "auth.json");
  }
  return path.join(resolveConfigDir(configDir), "cli-data", "auth.json");
}

export function readJsonObject(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const doc = JSON.parse(raw);
    return doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

export function writeJsonObject(filePath, doc, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
}

export function findInPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(sep)) {
    const clean = dir.trim().replace(/^"|"$/g, "");
    if (!clean) continue;
    for (const name of names) {
      for (const ext of exts) {
        const cand = path.join(clean, name.endsWith(ext) ? name : name + ext);
        if (fileExists(cand)) return cand;
      }
    }
  }
  return "";
}

export function resolveCodeartsBinary(explicitBin) {
  const isWin = process.platform === "win32";
  const home = os.homedir();
  const candidates = [];
  if (explicitBin && String(explicitBin).trim()) {
    candidates.push(String(explicitBin).trim());
  }
  if (isWin) {
    candidates.push(
      path.join(home, ".codeartsdoer", "installers", "bin", "codearts.exe"),
      path.join(home, ".codeartsdoer", "installers", "codearts.cmd"),
    );
  } else {
    candidates.push(
      path.join(home, ".codeartsdoer", "installers", "bin", "codearts"),
      path.join(home, ".codeartsdoer", "installers", "codearts"),
      path.join(home, ".local", "bin", "codearts"),
    );
  }
  const fromPath = findInPath(["codearts"]);
  if (fromPath) candidates.push(fromPath);

  for (const cand of candidates) {
    if (!fileExists(cand)) continue;
    // Prefer the underlying native binary over the `.cmd`/shell wrapper so
    // Clowder's isolated KERNEL_CONFIG_DIR / KERNEL_DATA_DIR / OPENCODE_CONFIG
    // environment variables are never overwritten by the wrapper script.
    const dir = path.dirname(cand);
    const base = path.basename(cand).toLowerCase();
    if (isWin && (base === "codearts.cmd" || base === "codearts.bat")) {
      const nativeExe = path.join(dir, "bin", "codearts.exe");
      if (fileExists(nativeExe)) return nativeExe;
    } else if (!isWin && base === "codearts") {
      const nativeBin = path.join(dir, "bin", "codearts");
      if (fileExists(nativeBin)) return nativeBin;
    }
    return cand;
  }
  return "";
}

export function buildCodeartsChildEnv(baseEnv, configDir, extra = {}) {
  const cfgDir = resolveConfigDir(configDir || baseEnv.KERNEL_CONFIG_DIR);
  const env = { ...baseEnv };
  const setIfUnset = (k, v) => {
    if (!String(env[k] || "").trim()) env[k] = v;
  };
  setIfUnset("SCENARIO", "codeartsdoer");
  setIfUnset("KERNEL_CONFIG_DIR", cfgDir);
  setIfUnset("KERNEL_DATA_DIR", path.join(cfgDir, "cli-data"));
  setIfUnset("KERNEL_STATE_DIR", path.join(cfgDir, "state"));
  setIfUnset("OPENCODE_CONFIG", path.join(cfgDir, CONFIG_FILE_NAME));
  setIfUnset("OPENCODE_CONFIG_FILE", "codearts_cli.json,codearts_cli.jsonc");
  setIfUnset("OPENCODE_DISABLE_AUTOUPDATE", "true");
  setIfUnset("OPENCODE_ALWAYS_NOTIFY_UPDATE", "false");
  setIfUnset("CODEARTS_DISABLE_AUTO_UPDATE", "true");
  setIfUnset("OMO_SEND_ANONYMOUS_TELEMETRY", "0");
  Object.assign(env, extra);
  return env;
}

export function parseAccountMeta(rawAccountId) {
  if (!rawAccountId) return {};
  if (typeof rawAccountId === "object") return rawAccountId;
  const parsed = safeJson(rawAccountId);
  return parsed || { user_name: String(rawAccountId).trim() };
}

export function extractHuaweiCredential(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof obj === "string") {
    obj = safeJson(obj);
    if (!obj) return null;
  }
  if (typeof obj !== "object") return null;

  // Support direct credential object `{ access_key_id, secret_access_key, security_token, ... }`
  if (typeof obj.access_key_id === "string" && obj.access_key_id && typeof obj.secret_access_key === "string" && obj.secret_access_key) {
    return obj;
  }
  // Support OAuth wrapper `{ type: "oauth", access: "{...}" }`
  if (typeof obj.access === "string") {
    const inner = safeJson(obj.access);
    if (inner?.access_key_id && inner?.secret_access_key) {
      return {
        ...inner,
        ...(typeof obj.refresh === "string" && obj.refresh.trim() && !inner.refresh_token ? { refresh_token: obj.refresh } : {}),
        ...(obj.accountId && !inner.domain_id ? { ...parseAccountMeta(obj.accountId) } : {}),
      };
    }
  }
  // Support CodeArts auth.json map `{ "inferhub-provider": { ... } }`
  if (obj["inferhub-provider"]) {
    return extractHuaweiCredential(obj["inferhub-provider"]);
  }
  return null;
}

export function hasEnvHuaweiCredential(env = process.env) {
  if (!env || typeof env !== "object") return { present: false, label: "" };
  if (String(env.CODEARTS_CLI_AK || "").trim() && String(env.CODEARTS_CLI_SK || "").trim()) {
    return { present: true, label: "CODEARTS_CLI_AK" };
  }
  if (String(env.HW_ACCESS_KEY || "").trim() && String(env.HW_SECRET_KEY || "").trim()) {
    return { present: true, label: "HW_ACCESS_KEY" };
  }
  return { present: false, label: "" };
}

export function readLocalAuthState(configDir) {
  const authPath = resolveAuthFilePath(configDir);
  const authDoc = readJsonObject(authPath);
  const entry = authDoc["inferhub-provider"];
  if (!entry || typeof entry !== "object") {
    return { present: false, authPath, entry: null, meta: {}, cred: null, hasRefresh: false, accessExpired: false, expired: false, expiresMs: 0 };
  }
  const meta = parseAccountMeta(entry.accountId);
  const cred = extractHuaweiCredential(entry);
  const hasRefresh = Boolean(
    (typeof entry.refresh === "string" && entry.refresh.trim()) ||
    (typeof cred?.refresh_token === "string" && cred.refresh_token.trim()),
  );
  const expiresMs = typeof entry.expires === "number" ? entry.expires : Date.parse(cred?.expires_at || "");
  const accessExpired = Number.isFinite(expiresMs) && expiresMs > 0 && expiresMs <= Date.now();
  // CodeArts OAuth temporary access tokens expire in ~30m-2h while the CLI
  // auto-refreshes via `refresh`. Only treat auth as expired when no refresh
  // token is present.
  const expired = accessExpired && !hasRefresh;
  return {
    present: true,
    authPath,
    entry,
    meta,
    cred,
    hasRefresh,
    accessExpired,
    expired,
    expiresMs: Number.isFinite(expiresMs) ? expiresMs : 0,
  };
}

// Read-only lookup of Magpie's CodeArts OAuth credentials (`~/.config/magpie/plugin-auth.json`),
// used solely for read-only quota/usage queries when the CLI's own auth.json is OS-encrypted.
// Never mutates Magpie's file or spends its one-time refresh token.
export function readMagpieCodeArtsCredentials(matchDomainId = "") {
  const magpieAuthPath = process.env.MAGPIE_PLUGIN_AUTH_PATH || path.join(os.homedir(), ".config", "magpie", "plugin-auth.json");
  const doc = readJsonObject(magpieAuthPath);
  const items = [];
  for (const [key, val] of Object.entries(doc)) {
    if (key !== "codearts" && !key.startsWith("codearts#")) continue;
    const list = Array.isArray(val) ? val : [val];
    for (const item of list) {
      const cred = extractHuaweiCredential(item);
      if (!cred) continue;
      const exp = typeof item?.expires === "number" ? item.expires : Date.parse(cred.expires_at || "");
      items.push({
        key,
        cred,
        domainId: String(cred.domain_id || item?.accountId || item?.uid || "").trim(),
        user: String(cred.user_phone || cred.user_name || item?.accountId || key).trim(),
        expiresMs: Number.isFinite(exp) ? exp : 0,
      });
    }
  }
  if (items.length === 0) return null;
  if (matchDomainId) {
    const exact = items.find((x) => x.domainId === matchDomainId);
    if (exact) return exact;
  }
  // Prefer the non-expired credential with the furthest expiry
  items.sort((a, b) => b.expiresMs - a.expiresMs);
  return items[0];
}

export function extractConfiguredModels(configDir) {
  const cfgPath = resolveCodeartsConfigPath(configDir);
  const cfg = readJsonObject(cfgPath);
  const options = [];
  const seen = new Set();
  const defaultModel = String(cfg.model || "").trim();

  const add = (id, label, group) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    options.push({
      id: clean,
      label: String(label || "").trim() || clean,
      ...(group ? { group } : {}),
      ...(defaultModel && clean === defaultModel ? { isDefault: true } : {}),
    });
  };

  const providers = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
  for (const provID of Object.keys(providers).sort()) {
    const prov = providers[provID];
    if (!prov || typeof prov !== "object") continue;
    const group = String(prov.name || provID).trim();
    const models = prov.models && typeof prov.models === "object" ? prov.models : {};
    for (const mid of Object.keys(models).sort()) {
      const m = models[mid];
      add(`${provID}/${mid}`, m?.name || mid, group);
    }
  }
  return { options, defaultModel, providerIds: Object.keys(providers) };
}

export function parseCodeartsModelsOutput(stdout) {
  const options = [];
  const seen = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("model_id") || /^-+$/.test(trimmed)) continue;
    const m = /^([a-zA-Z0-9._-]+\/[^\s]+)(?:\s+(.+))?$/.exec(trimmed);
    if (!m) continue;
    const id = m[1].trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const label = (m[2] || "").trim() || id.split("/").slice(1).join("/");
    const provID = id.split("/")[0];
    options.push({
      id,
      label,
      group: provID === "huaweicloud-maas" ? "Huawei Cloud MaaS" : provID,
    });
  }
  return options;
}

export function ensureProviderHookInConfig(cfg, hookPath) {
  if (!hookPath) return;
  const norm = (p) => path.resolve(String(p || "")).toLowerCase();
  const want = norm(hookPath);
  const list = Array.isArray(cfg.plugin) ? cfg.plugin.filter((x) => typeof x === "string" && x.trim()) : [];
  if (!list.some((p) => norm(p) === want)) {
    list.push(hookPath);
  }
  cfg.plugin = list;
}

export function removeProviderHookInConfig(cfg, hookPath) {
  if (!cfg || !Array.isArray(cfg.plugin) || cfg.plugin.length === 0) return false;
  const want = hookPath ? path.resolve(String(hookPath)).toLowerCase() : "";
  const next = cfg.plugin.filter((entry) => {
    if (typeof entry !== "string" || !entry.trim()) return false;
    const norm = path.resolve(entry).toLowerCase();
    if (want && norm === want) return false;
    if (!want && path.basename(norm) === "codearts-provider-hook.mjs") return false;
    return true;
  });
  if (next.length === cfg.plugin.length) return false;
  if (next.length === 0) {
    delete cfg.plugin;
  } else {
    cfg.plugin = next;
  }
  return true;
}

export function renderCodeartsProviderBlock(prov, apiKey) {
  const isAnthropic = String(prov.protocol || "").toLowerCase() === "anthropic-messages" || String(prov.protocol || "").toLowerCase() === "anthropic";
  const npm = isAnthropic ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible";
  const baseURL = String(prov.baseUrl || "").trim() || PRESET_BASE_URLS[String(prov.preset || "").toLowerCase()] || "";
  const modelsList = Array.isArray(prov.models) && prov.models.length > 0 ? prov.models : ["default"];
  const models = {};
  for (const m of modelsList) {
    const id = String(m || "").trim();
    if (!id) continue;
    models[id] = { name: id };
  }
  const options = {};
  if (baseURL) options.baseURL = baseURL;
  if (apiKey) options.apiKey = apiKey;
  return {
    npm,
    name: String(prov.name || prov.preset || prov.id || "custom").trim(),
    options,
    models,
  };
}

export function symlinkHostItems(srcDir, dstDir, names) {
  if (!srcDir || !dstDir) return;
  for (const name of names) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      const stat = fs.lstatSync(src);
      fs.symlinkSync(src, dst, stat.isDirectory() ? "junction" : "file");
    } catch {
      try {
        fs.cpSync(src, dst, { recursive: true });
      } catch {
        // best effort
      }
    }
  }
}
