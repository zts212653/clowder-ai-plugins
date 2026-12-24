#!/usr/bin/env node
/**
 * Scans GitHub repositories tagged with `topic:clowder-plugin`, validates each repo's
 * `clowder-plugin.json` (single-plugin repo) or `clowder-plugins.json` (collection repo),
 * and writes a static index (`discover.json`) consumed by Clowder-L's Discover tab.
 */

import fs from "node:fs";
import path from "node:path";

const TOPIC = process.env.CLOWDER_PLUGIN_TOPIC || "clowder-plugin";
const OFFICIAL_REPO = (process.env.CLOWDER_OFFICIAL_REPO || "zts212653/clowder-ai-plugins").toLowerCase();
const GITHUB_API = (process.env.GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
const GITHUB_RAW = (process.env.GITHUB_RAW || "https://raw.githubusercontent.com").replace(/\/+$/, "");
const TOKEN = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
const OUT_FILE = process.argv[2] || "discover.json";

const VALID_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".ico"]);

function headers(extra = {}) {
  const h = {
    Accept: "application/vnd.github+json",
    "User-Agent": "clowder-plugins-discover/1.0",
    ...extra,
  };
  if (TOKEN) h.Authorization = `Bearer ${TOKEN}`;
  return h;
}

async function fetchJSON(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: headers(), signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function safeRelPath(rel) {
  const s = String(rel || "").trim().replace(/\\/g, "/");
  if (!s || s.startsWith("/") || s.includes(":") || s.includes("..")) return "";
  const norm = path.posix.normalize(s).replace(/^\/+/, "");
  if (!norm || norm === "." || norm.startsWith("..")) return "";
  return norm;
}

function buildRawIconURL(repo, branch, subpath, relIcon) {
  const cleanIcon = safeRelPath(relIcon);
  if (!cleanIcon) return "";
  const ext = path.posix.extname(cleanIcon).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return "";
  const cleanSub = safeRelPath(subpath);
  const full = cleanSub ? `${cleanSub}/${cleanIcon}` : cleanIcon;
  return `${GITHUB_RAW}/${repo}/${encodeURIComponent(branch)}/${full}`;
}

function summarizeCapabilities(mf) {
  const caps = [];
  const actions = new Set(
    Array.isArray(mf?.hook?.actions)
      ? mf.hook.actions.map((a) => String(a).trim().toLowerCase())
      : [],
  );
  const hasCmd = Boolean(
    mf?.hook &&
      ((Array.isArray(mf.hook.command) && mf.hook.command.length > 0) ||
        (mf.hook.commandByOs && Object.keys(mf.hook.commandByOs).length > 0)),
  );
  const supportsAction = (name) => hasCmd && actions.has(name);

  const proto = String(mf?.runtime?.protocol || "acp").toUpperCase();
  caps.push(`CLI 运行 (${proto})`);
  if (mf?.library) caps.push("资源库写回");
  if (mf?.accounts) {
    caps.push(mf.accounts.acceptsApiProviders ? "API 服务商同步" : "多账号隔离");
  }
  const hasUsage =
    (String(mf?.usage?.mode || "").toLowerCase() === "direct" && supportsAction("fetch_usage")) ||
    (Boolean(mf?.accounts?.supportsQuota) && supportsAction("probe_quota"));
  if (hasUsage) caps.push("用量管理");

  const cu = mf?.cliUpdate;
  const hasOneClickInstall =
    supportsAction("install_cli") ||
    Boolean(cu?.installScript && (String(cu.installScript.unix || "").trim() || String(cu.installScript.windows || "").trim())) ||
    (Array.isArray(cu?.npm) && cu.npm.length > 0) ||
    (Array.isArray(cu?.brew) && cu.brew.length > 0) ||
    (Array.isArray(cu?.winget) && cu.winget.length > 0) ||
    Boolean(String(cu?.pypi || "").trim());
  if (hasOneClickInstall) caps.push("一键安装");

  const hasVersionUpgrade =
    supportsAction("check_latest") ||
    supportsAction("update_cli") ||
    Boolean(cu?.selfUpdate && Array.isArray(cu.selfUpdate.args) && cu.selfUpdate.args.length > 0) ||
    (Array.isArray(cu?.npm) && cu.npm.length > 0) ||
    (Array.isArray(cu?.brew) && cu.brew.length > 0) ||
    (Array.isArray(cu?.winget) && cu.winget.length > 0) ||
    Boolean(String(cu?.pypi || "").trim());
  if (hasVersionUpgrade) caps.push("版本升级");

  if (mf?.catCafe) caps.push("猫咖主题");
  if (Array.isArray(mf?.skills) && mf.skills.length > 0) caps.push("技能包");
  if (Array.isArray(mf?.mcpServers) && mf.mcpServers.length > 0) caps.push("MCP 服务");
  if (supportsAction("install") || supportsAction("update") || supportsAction("uninstall")) {
    caps.push("工具生命周期");
  }
  if (Array.isArray(mf?.settings) && mf.settings.length > 0) caps.push("配置表单");
  return caps;
}

const ALLOWED_EXTENSION_HOOK_ACTIONS = new Set([
  "install",
  "update",
  "uninstall",
  "feedback_status",
  "feedback_submit",
  "discover_plugins",
]);

function extensionCapabilities(mf) {
  // Reject unknown/unapproved permission or process fields on v2 extensions.
  if ("permissions" in mf ||
      [mf.hooks, mf.mcpServers].some(v => v != null && (!Array.isArray(v) || v.length))) return null;
  const caps = [];
  const seen = new Set();
  const slots = new Set(["composer_toolbar", "sidebar_nav", "scene_tab", "settings_tab"]);
  for (const key of ["uiSlots", "contentProviders"]) {
    const surfaces = mf[key] ?? [];
    if (!Array.isArray(surfaces)) return null;
    for (const s of surfaces) {
      if (!s || typeof s.entry !== "string" || safeRelPath(s.entry) !== s.entry ||
          !/^[\w./-]+\.html$/.test(s.entry)) return null;
      if (key === "uiSlots") {
        if (!slots.delete(s.slot)) return null;
      } else {
        if (!Array.isArray(s.extensions) || !s.extensions.length) return null;
        for (const ext of s.extensions) {
          if (typeof ext !== "string" || !/^\.[a-z0-9]{1,16}$/.test(ext) || seen.has(ext)) return null;
          seen.add(ext);
        }
      }
    }
    if (surfaces.length) caps.push(key === "uiSlots" ? "ui-slot" : "content-provider");
  }
  if (mf.skills != null) {
    if (!Array.isArray(mf.skills)) return null;
    const skillNames = new Set();
    for (const rel of mf.skills) {
      if (typeof rel !== "string" || safeRelPath(rel) !== rel) return null;
      const base = path.posix.basename(rel);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(base) || skillNames.has(base)) return null;
      skillNames.add(base);
    }
    if (mf.skills.length) caps.push("技能包");
  }
  if (mf.hook != null) {
    const actions = Array.isArray(mf.hook.actions) ? mf.hook.actions.map((a) => String(a).trim().toLowerCase()) : [];
    const hasCmd = (Array.isArray(mf.hook.command) && mf.hook.command.length > 0) ||
      (mf.hook.commandByOs && Object.keys(mf.hook.commandByOs).length > 0);
    if (!hasCmd || actions.length === 0 || !actions.every((a) => ALLOWED_EXTENSION_HOOK_ACTIONS.has(a))) {
      return null;
    }
    if (actions.some((a) => a === "install" || a === "update" || a === "uninstall")) {
      caps.push("工具生命周期");
    }
  }
  if (mf.kind && mf.kind !== "extension" && !caps.includes(mf.kind)) return null;
  if (mf.capabilities != null && (!Array.isArray(mf.capabilities) ||
      mf.capabilities.length !== caps.length || !caps.every(cap => mf.capabilities.includes(cap)))) return null;
  return caps.length ? caps : null;
}

export function validateManifest(mf) {
  if (!mf || typeof mf !== "object") return null;
  const ver = mf.schemaVersion ?? 1;
  if (ver !== 1 && ver !== 2) return null;
  const id = String(mf.id || "").trim().toLowerCase();
  if (!VALID_ID.test(id)) return null;
  const name = String(mf.name || "").trim();
  if (!name) return null;
  const kind = ver === 2 ? "extension" : String(mf.kind || "cli-harness").trim().toLowerCase();
  if (ver === 1) {
    if (!String(mf.binary?.name || "").trim() || kind !== "cli-harness") return null;
    if (String(mf.runtime?.protocol || "acp").trim().toLowerCase() !== "acp") return null;
  }
  const capabilities = ver === 2 ? extensionCapabilities(mf) : summarizeCapabilities(mf);
  if (!capabilities) return null;
  return {
    id,
    name,
    version: String(mf.version || "0.0.0").trim() || "0.0.0",
    description: String(mf.description || "").trim(),
    author: String(mf.author || "").trim(),
    kind,
    color: String(mf.color || "").trim(),
    icon: String(mf.icon || "").trim(),
    hasHook: Boolean(
      mf.hook &&
        ((Array.isArray(mf.hook.command) && mf.hook.command.length > 0) ||
          (mf.hook.commandByOs && Object.keys(mf.hook.commandByOs).length > 0)),
    ),
    hookActions: Array.isArray(mf.hook?.actions) ? mf.hook.actions.map(String) : [],
    capabilities,
  };
}

async function inspectRepo(repoItem) {
  const repo = repoItem.full_name;
  const branch = repoItem.default_branch || "main";
  const repoURL = repoItem.html_url || `https://github.com/${repo}`;
  const cloneURL = `https://github.com/${repo}.git`;
  const owner = repoItem.owner?.login || repo.split("/")[0];
  const ownerAvatar = repoItem.owner?.avatar_url || "";
  const license =
    repoItem.license?.spdx_id && repoItem.license.spdx_id !== "NOASSERTION"
      ? repoItem.license.spdx_id
      : "";
  const baseMeta = {
    repo,
    repoUrl: repoURL,
    source: cloneURL,
    defaultBranch: branch,
    owner,
    ownerAvatar,
    stars: Number(repoItem.stargazers_count || 0),
    license,
    pushedAt: repoItem.pushed_at || "",
    official: repo.toLowerCase() === OFFICIAL_REPO,
  };

  // 1. Single-plugin repository (clowder-plugin.json at root)
  const rootManifest = await fetchJSON(`${GITHUB_RAW}/${repo}/${encodeURIComponent(branch)}/clowder-plugin.json`);
  const parsedRoot = validateManifest(rootManifest);
  if (parsedRoot) {
    return [
      {
        ...baseMeta,
        id: parsedRoot.id,
        name: parsedRoot.name,
        version: parsedRoot.version,
        description: parsedRoot.description || String(repoItem.description || "").trim(),
        author: parsedRoot.author || owner,
        kind: parsedRoot.kind,
        color: parsedRoot.color,
        iconUrl: buildRawIconURL(repo, branch, "", parsedRoot.icon),
        subpath: "",
        hasHook: parsedRoot.hasHook,
        hookActions: parsedRoot.hookActions,
        capabilities: parsedRoot.capabilities,
      },
    ];
  }

  // 2. Multi-plugin collection repository (`clowder-plugins.json`)
  const col = await fetchJSON(`${GITHUB_RAW}/${repo}/${encodeURIComponent(branch)}/clowder-plugins.json`);
  if (!col || !Array.isArray(col.plugins) || col.plugins.length === 0) {
    return [];
  }

  const out = [];
  for (const entry of col.plugins.slice(0, 50)) {
    const subpath = safeRelPath(entry?.path);
    if (!subpath) continue;
    const subManifest = await fetchJSON(
      `${GITHUB_RAW}/${repo}/${encodeURIComponent(branch)}/${subpath}/clowder-plugin.json`,
    );
    const parsed = validateManifest(subManifest);
    if (!parsed) continue;
    out.push({
      ...baseMeta,
      id: parsed.id,
      name: parsed.name,
      version: parsed.version,
      description: parsed.description || String(entry?.description || "").trim(),
      author: parsed.author || owner,
      kind: parsed.kind,
      color: parsed.color,
      iconUrl: buildRawIconURL(repo, branch, subpath, parsed.icon),
      subpath,
      hasHook: parsed.hasHook,
      hookActions: parsed.hookActions,
      capabilities: parsed.capabilities,
    });
  }
  return out;
}

async function searchTaggedRepos() {
  const repos = [];
  const seen = new Set();
  for (let page = 1; page <= 5; page++) {
    const q = encodeURIComponent(`topic:${TOPIC} archived:false fork:false`);
    const url = `${GITHUB_API}/search/repositories?q=${q}&sort=stars&order=desc&per_page=100&page=${page}`;
    const data = await fetchJSON(url, 30000);
    if (!data || !Array.isArray(data.items)) break;
    for (const item of data.items) {
      const key = String(item.full_name || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      repos.push(item);
    }
    if (data.items.length < 100 || repos.length >= (data.total_count || 0)) break;
  }
  return repos;
}

async function main() {
  const repos = await searchTaggedRepos();
  const plugins = [];
  const concurrency = 8;
  let idx = 0;

  async function worker() {
    while (idx < repos.length) {
      const cur = repos[idx++];
      const found = await inspectRepo(cur);
      plugins.push(...found);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, repos.length)) }, worker));

  // Official repo first, then stars desc, then id asc.
  plugins.sort((a, b) => {
    if (a.official !== b.official) return a.official ? -1 : 1;
    if (a.stars !== b.stars) return b.stars - a.stars;
    return a.id.localeCompare(b.id);
  });

  const doc = {
    version: 1,
    topic: TOPIC,
    generated: new Date().toISOString(),
    repoCount: repos.length,
    plugins,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(doc, null, 2) + "\n", "utf8");
  console.log(`Generated ${OUT_FILE}: ${plugins.length} plugin(s) from ${repos.length} tagged repo(s).`);
}

if (import.meta.main) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
