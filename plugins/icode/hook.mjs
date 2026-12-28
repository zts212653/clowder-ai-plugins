import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function shortHash(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 8);
}

function unquoteYAML(val) {
  const s = String(val || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseModelYAML(raw, fallbackId) {
  const meta = { id: String(fallbackId || "").trim(), name: "", provider: "", modelId: "", hasKey: false };
  for (const ln of String(raw || "").split(/\r?\n/)) {
    const trimmed = ln.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (ln.startsWith(" ") || ln.startsWith("\t")) continue;
    const idx = trimmed.indexOf(":");
    if (idx < 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = unquoteYAML(trimmed.slice(idx + 1));
    if (k === "id" && v) meta.id = v;
    else if (k === "name") meta.name = v;
    else if (k === "provider") meta.provider = v;
    else if (k === "model_id") meta.modelId = v;
    else if (k === "api_key" && v) meta.hasKey = true;
  }
  if (!meta.name) meta.name = meta.id;
  return meta;
}

function scanModelProfiles(configDir) {
  if (!configDir) return [];
  const modelsDir = path.join(configDir, "models");
  let entries;
  try {
    entries = fs.readdirSync(modelsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".yaml") && !lower.endsWith(".yml")) continue;
    try {
      const content = fs.readFileSync(path.join(modelsDir, entry.name), "utf8");
      const base = entry.name.replace(/\.(ya?ml)$/i, "");
      const meta = parseModelYAML(content, base);
      if (meta.id && (meta.modelId || meta.hasKey)) {
        out.push({ ...meta, file: entry.name, content });
      }
    } catch {
      // skip unreadable file
    }
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function summarizeNames(names) {
  const clean = names.map((s) => String(s || "").trim()).filter(Boolean);
  if (clean.length === 0) return "";
  return clean.length > 2 ? `${clean[0]}, ${clean[1]} +${clean.length - 2}` : clean.join(", ");
}

function parseModelsJSON(raw) {
  try {
    const doc = JSON.parse(String(raw || ""));
    if (!doc || !Array.isArray(doc.models) || doc.models.length === 0) return null;
    const activeId = String(doc.active || "").trim();
    const seen = new Set();
    const options = [];
    let defaultModel = "";
    let defaultModelLabel = "";
    for (const m of doc.models) {
      const id = String(m.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = String(m.name || "").trim() || id;
      const resolvedModel = String(m.modelId || m.model_id || "").trim() || undefined;
      const isDefault = Boolean(m.active) || (activeId !== "" && id === activeId);
      options.push({
        id,
        label,
        group: String(m.provider || "").trim() || undefined,
        description: resolvedModel,
        resolvedModel,
        isDefault: isDefault || undefined,
      });
      if (isDefault && !defaultModel) {
        defaultModel = id;
        defaultModelLabel = label;
      }
    }
    if (options.length === 0) return null;
    return { options, defaultModel, defaultModelLabel };
  } catch {
    return null;
  }
}

function summarizeBundle(rawInput) {
  const text = String(rawInput || "").trim();
  if (!text) return null;
  let files = {};
  if (text.startsWith("{")) {
    try {
      const doc = JSON.parse(text);
      if (doc && typeof doc.models === "object" && doc.models) {
        files = doc.models;
      } else if (doc && typeof doc === "object") {
        files = doc;
      }
    } catch {
      return null;
    }
  } else {
    const meta = parseModelYAML(text, "profile");
    if (!meta.id || (!meta.modelId && !meta.hasKey)) return null;
    const fname = `${sanitizeSeg(meta.id)}.yaml`;
    files = { [fname]: text };
  }
  const cleanFiles = {};
  const names = [];
  for (const [k, v] of Object.entries(files)) {
    if (typeof v !== "string" || !v.trim()) continue;
    const base = path.basename(k);
    if (!base) continue;
    cleanFiles[base] = v;
    const fallbackId = base.replace(/\.(ya?ml)$/i, "");
    names.push(parseModelYAML(v, fallbackId).name || fallbackId);
  }
  names.sort();
  if (names.length === 0) return null;
  const label = summarizeNames(names);
  return { files: cleanFiles, label };
}

function sanitizeSeg(s) {
  return String(s || "custom").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "custom";
}

function renderProviderYAML(prov, apiKey) {
  const slug = sanitizeSeg(prov.preset && prov.preset !== "custom" ? prov.preset : prov.id || prov.name);
  const id = `clowder-${slug}`;
  const providerKind = String(prov.protocol || "").toLowerCase() === "anthropic" ? "anthropic" : "openai";
  const modelId = Array.isArray(prov.models) && prov.models[0] ? String(prov.models[0]).trim() : "default";
  const lines = [
    "# Managed by Clowder Library — do not hand-edit",
    `id: ${id}`,
    `name: ${JSON.stringify(String(prov.name || id))}`,
    `provider: ${providerKind}`,
    `model_id: ${modelId}`,
  ];
  if (prov.baseUrl && String(prov.baseUrl).trim()) {
    lines.push(`base_url: ${String(prov.baseUrl).trim()}`);
  }
  lines.push(`api_key: ${JSON.stringify(String(apiKey || ""))}`);
  return lines.join("\n") + "\n";
}

function symlinkHostItems(srcDir, dstDir, names) {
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

function activeProviderKey(prov) {
  if (!Array.isArray(prov.keys)) return null;
  const active = prov.keys.find((k) => k.active && k.apiKey);
  return active || prov.keys.find((k) => k.apiKey) || null;
}

function handle(req) {
  const cfgDir = req.configDir || "";
  switch (req.action) {
    case "check_auth": {
      const profiles = scanModelProfiles(cfgDir);
      if (profiles.length > 0) {
        return { state: "logged_in", account: summarizeNames(profiles.map((p) => p.name)) };
      }
      if (req.binPath) {
        try {
          const out = execFileSync(req.binPath, ["model", "--json"], {
            encoding: "utf8",
            timeout: 5000,
            stdio: ["ignore", "pipe", "ignore"],
          });
          const parsed = parseModelsJSON(out);
          if (parsed && parsed.options.length > 0) {
            return { state: "logged_in", account: parsed.defaultModelLabel || parsed.options[0].label };
          }
        } catch {
          // ignore probe error
        }
      }
      return { state: "logged_out", detail: "未配置模型档案" };
    }

    case "probe_models": {
      if (req.binPath) {
        try {
          const out = execFileSync(req.binPath, ["model", "--json"], {
            encoding: "utf8",
            timeout: 7000,
            stdio: ["ignore", "pipe", "ignore"],
          });
          const parsed = parseModelsJSON(out);
          if (parsed) return parsed;
        } catch {
          // fallback to scanning local YAML files
        }
      }
      const profiles = scanModelProfiles(cfgDir);
      if (profiles.length === 0) return { options: [] };
      return {
        options: profiles.map((p) => ({
          id: p.id,
          label: p.name,
          group: p.provider || undefined,
          description: p.modelId || undefined,
          resolvedModel: p.modelId || undefined,
        })),
      };
    }

    case "read_live": {
      const profiles = scanModelProfiles(cfgDir);
      if (profiles.length === 0) return { accounts: [], activeId: "" };
      const files = {};
      for (const p of profiles) files[p.file] = p.content;
      const authObj = { models: files };
      const rawStr = JSON.stringify(authObj);
      const user = `icode-${shortHash(rawStr)}`;
      const label = summarizeNames(profiles.map((p) => p.name));
      return {
        accounts: [{ user, alias: label, plan: "BYOK", authKind: "profile", source: "live", auth: authObj }],
        activeId: user,
      };
    }

    case "parse_account": {
      const sum = summarizeBundle(req.payload?.raw);
      if (!sum) throw new Error("请粘贴有效的 iCode 模型 YAML 档案或 models bundle JSON");
      const authObj = { models: sum.files };
      const user = `icode-${shortHash(JSON.stringify(authObj))}`;
      return {
        user,
        alias: (req.payload?.alias || "").trim() || sum.label,
        plan: "BYOK",
        authKind: "profile",
        source: "api-key",
        auth: authObj,
      };
    }

    case "write_live": {
      if (!cfgDir) throw new Error("未找到 iCode 配置目录");
      const sum = summarizeBundle(JSON.stringify(req.payload?.account?.auth || ""));
      if (!sum) throw new Error("缺少有效的 iCode 模型档案");
      const modelsDir = path.join(cfgDir, "models");
      fs.mkdirSync(modelsDir, { recursive: true });
      for (const [fname, content] of Object.entries(sum.files)) {
        fs.writeFileSync(path.join(modelsDir, path.basename(fname)), content, { mode: 0o600 });
      }
      return { ok: true };
    }

    case "prepare_runtime": {
      const profileDir = req.payload?.profileDir;
      const sum = summarizeBundle(JSON.stringify(req.payload?.account?.auth || ""));
      if (!profileDir || !sum) throw new Error("缺少 iCode 隔离凭证或目录");
      const isWin = req.os === "windows";
      const chrysDir = isWin ? path.join(profileDir, "chrys") : path.join(profileDir, ".chrys");
      const modelsDir = path.join(chrysDir, "models");
      fs.mkdirSync(modelsDir, { recursive: true });
      symlinkHostItems(cfgDir, chrysDir, ["settings.yaml", "hooks", "mcp.json", "AGENTS.md"]);
      for (const [fname, content] of Object.entries(sum.files)) {
        fs.writeFileSync(path.join(modelsDir, path.basename(fname)), content, { mode: 0o600 });
      }
      return {
        extraEnv: isWin ? { APPDATA: profileDir } : { HOME: profileDir },
      };
    }

    case "sync_providers": {
      const targetId = req.payload?.targetId || "icode";
      const providers = Array.isArray(req.payload?.providers) ? req.payload.providers : [];
      const prevOwned = Array.isArray(req.payload?.prevOwned) ? req.payload.prevOwned : [];
      if (!cfgDir) return { owned: prevOwned };
      const desired = new Map();
      for (const prov of providers) {
        if (!prov.targets || !prov.targets[targetId]) continue;
        const k = activeProviderKey(prov);
        if (!k) continue;
        const slug = sanitizeSeg(prov.preset && prov.preset !== "custom" ? prov.preset : prov.id || prov.name);
        const fname = `clowder-${slug}.yaml`;
        desired.set(fname, { prov, key: k.apiKey });
      }
      const desiredFiles = Array.from(desired.keys()).sort();
      if (desiredFiles.length === 0 && prevOwned.length === 0) {
        return { owned: [] };
      }
      const modelsDir = path.join(cfgDir, "models");
      if (desiredFiles.length > 0) fs.mkdirSync(modelsDir, { recursive: true });
      for (const old of prevOwned) {
        if (!desired.has(old) && String(old).startsWith("clowder-")) {
          try {
            fs.unlinkSync(path.join(modelsDir, path.basename(old)));
          } catch {
            // ignore
          }
        }
      }
      for (const fname of desiredFiles) {
        const { prov, key } = desired.get(fname);
        fs.writeFileSync(path.join(modelsDir, fname), renderProviderYAML(prov, key), { mode: 0o600 });
      }
      return { owned: desiredFiles };
    }

    case "prepare_provider_runtime": {
      const prov = req.payload?.provider;
      const key = req.payload?.key;
      const profileDir = req.payload?.profileDir;
      if (!prov || !key?.apiKey || !profileDir) throw new Error("缺少 API 服务商密钥或隔离目录");
      const isWin = req.os === "windows";
      const chrysDir = isWin ? path.join(profileDir, "chrys") : path.join(profileDir, ".chrys");
      const modelsDir = path.join(chrysDir, "models");
      fs.mkdirSync(modelsDir, { recursive: true });
      symlinkHostItems(cfgDir, chrysDir, ["settings.yaml", "hooks", "mcp.json", "AGENTS.md"]);
      const slug = sanitizeSeg(prov.preset && prov.preset !== "custom" ? prov.preset : prov.id || prov.name);
      fs.writeFileSync(path.join(modelsDir, `clowder-${slug}.yaml`), renderProviderYAML(prov, key.apiKey), {
        mode: 0o600,
      });
      return {
        extraEnv: isWin ? { APPDATA: profileDir } : { HOME: profileDir },
      };
    }

    default:
      throw new Error(`unsupported action: ${req.action}`);
  }
}

export { handle, parseModelsJSON };

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const result = handle(req);
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n");
    process.exit(0);
  });
}
