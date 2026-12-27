import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NdjsonPeer } from "./src/rpc.mjs";
import { prepareDataDir, writePrivateJson } from "./src/zcode-runtime.mjs";

const BRIDGE = fileURLToPath(new URL("./bin/zcode-acp.mjs", import.meta.url));

// A bare key is taken as the BigModel Coding Plan, like Clowder's own "智谱 ZAI" preset.
const DEFAULT_TEMPLATE = "bigmodel-api";
const ACCOUNT_FILE = "clowder-account.json"; // the account chosen in Clowder
const PROVIDERS_FILE = "clowder-providers.json"; // API providers synced by Clowder
const API_KEY_FILE = "api-key"; // written by hand
const PLAN_NAMES = { "bigmodel-api": "BigModel Coding Plan", "zai-api": "Z.ai Coding Plan" };
const API_TYPES = { "openai-completions": "openai-chat-completions", "anthropic-messages": "anthropic-messages" };

const text = (value) => String(value ?? "").trim();

/** Rebuild a provider entry from the fields the bridge knows, or null without a key. */
function normalizeSpec(input) {
  const apiKey = text(input?.apiKey);
  if (!apiKey) return null;
  const spec = { apiKey };
  for (const field of ["id", "name", "template", "baseUrl", "apiType"]) {
    if (text(input[field])) spec[field] = text(input[field]);
  }
  const models = (Array.isArray(input.models) ? input.models : []).map(text).filter(Boolean);
  if (models.length) spec.models = models;
  if (!spec.template && !spec.baseUrl) spec.template = DEFAULT_TEMPLATE;
  if (!spec.template && !models.length) throw new Error("自定义 baseUrl 时需要同时填写 models");
  return spec;
}

function parseCredential(raw) {
  const value = text(raw);
  if (!value.startsWith("{")) {
    if (!value || /\s/.test(value)) throw new Error("请粘贴一个 API Key，或包含 apiKey 的 JSON");
    return normalizeSpec({ apiKey: value });
  }
  let doc;
  try {
    doc = JSON.parse(value);
  } catch {
    throw new Error("JSON 格式不正确"); // the parser's message would quote the key
  }
  const { id, ...fields } = doc;
  const spec = normalizeSpec(fields);
  if (!spec) throw new Error("JSON 里缺少 apiKey");
  return spec;
}

function readProviders(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  try {
    const { providers } = JSON.parse(raw);
    return Array.isArray(providers) ? providers : [];
  } catch {
    throw new Error(`${file} 不是有效的 JSON`);
  }
}

function readLiveSpec(configDir) {
  if (!configDir) return null;
  const [saved] = readProviders(path.join(configDir, ACCOUNT_FILE));
  if (saved) return normalizeSpec(saved);
  try {
    return normalizeSpec({ apiKey: fs.readFileSync(path.join(configDir, API_KEY_FILE), "utf8") });
  } catch {
    return null;
  }
}

const planName = (spec) => spec.name || PLAN_NAMES[spec.template] || spec.template || new URL(spec.baseUrl).host;

function toAccount(spec, source, alias) {
  const hash = crypto.createHash("sha256").update(JSON.stringify([spec.template, spec.baseUrl, spec.apiKey])).digest("hex");
  return {
    user: `zcode-${hash.slice(0, 8)}`,
    alias: text(alias) || planName(spec),
    plan: planName(spec),
    authKind: "api-key",
    source,
    auth: spec,
  };
}

/** Clowder API provider + key -> bridge provider. */
function providerSpec(provider, apiKey) {
  const name = text(provider.name) || text(provider.id);
  const slug = (text(provider.id) || name).toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const base = { id: `clowder-${slug}`, name, apiKey };
  const baseUrl = text(provider.baseUrl).replace(/\/+$/, "");
  // Coding Plan endpoints: ZCode's own templates know the right protocol and models.
  if (/^https:\/\/open\.bigmodel\.cn\/api\/(coding|anthropic)(\/|$)/.test(baseUrl)) return { ...base, template: "bigmodel-api" };
  if (/^https:\/\/api\.z\.ai\/api\/(coding|anthropic)(\/|$)/.test(baseUrl)) return { ...base, template: "zai-api" };
  const apiType = API_TYPES[provider.protocol];
  if (!apiType) throw new Error(`ZCode 不支持「${name}」的协议 ${text(provider.protocol) || "（空）"}`);
  if (!baseUrl) throw new Error(`「${name}」缺少接口地址`);
  const models = (Array.isArray(provider.models) ? provider.models : []).map(text).filter(Boolean);
  if (!models.length) throw new Error(`「${name}」没有填写模型，ZCode 至少需要一个模型 ID`);
  return { ...base, baseUrl, apiType, models };
}

/** A member's own key in its own file. Sessions, MCP servers and skills stay in the shared home. */
function bindToProfile(profileDir, spec) {
  if (!profileDir || !spec) throw new Error("缺少 API Key 或成员隔离目录");
  const file = path.join(profileDir, "provider.json");
  writePrivateJson(file, { providers: [spec] });
  return { extraEnv: { ZCODE_ACP_PROVIDER_FILE: file }, stripEnv: ["ZCODE_ACP_API_KEY"] };
}

/** For writing keys: refuses a directory that leads into the desktop ZCode data, like the bridge does. */
function writableConfigDir(req) {
  return prepareDataDir(requireConfigDir(req));
}

function requireConfigDir(req) {
  if (!req.configDir) throw new Error("未找到 ZCode 插件数据目录");
  return req.configDir;
}

function launchSpec(req) {
  if (!req.binPath) throw new Error("未找到 ZCode，请先安装 ZCode 桌面端");
  const dir = requireConfigDir(req);
  return {
    binary: process.execPath,
    args: [
      BRIDGE,
      "--zcode-cli", req.binPath,
      "--data-dir", dir,
      "--provider-template", DEFAULT_TEMPLATE,
      "--provider-file", path.join(dir, ACCOUNT_FILE),
      "--provider-file", path.join(dir, PROVIDERS_FILE),
    ],
  };
}

/** Ask ZCode itself (no model request is made). Clowder's built-in probe does not read ACP configOptions. */
async function probeModels({ binary, args }) {
  const child = spawn(binary, args, { stdio: ["pipe", "pipe", "ignore"] });
  const peer = new NdjsonPeer({ readable: child.stdout, writable: child.stdin, dialect: "acp", label: "zcode-acp" });
  try {
    await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: 12_000 });
    const session = await peer.request("session/new", { cwd: os.tmpdir(), mcpServers: [] }, { timeoutMs: 12_000 });
    const model = session.configOptions.find((option) => option.id === "model");
    const refs = model.options.map((option) => JSON.parse(option.value));
    const options = model.options.map((option, index) => {
      const [providerId, modelId] = refs[index];
      const unique = refs.filter((ref) => ref[1] === modelId).length === 1;
      const { thoughtLevels, defaultThoughtLevel } = option._meta.zcode;
      return {
        id: unique ? modelId : `${providerId}/${modelId}`,
        label: option.name,
        group: option.description,
        isDefault: option.value === model.currentValue || undefined,
        effortLevels: thoughtLevels,
        defaultEffort: defaultThoughtLevel ?? undefined,
      };
    });
    const current = options.find((option) => option.isDefault);
    return {
      options,
      defaultModel: current?.id,
      defaultModelLabel: current?.label,
      defaultEffortLevels: current?.effortLevels,
      defaultEffort: current?.defaultEffort,
    };
  } finally {
    child.stdin.end(); // the bridge closes ZCode and removes its provider file before it exits
  }
}

function handle(req) {
  const payload = req.payload ?? {};
  switch (req.action) {
    case "resolve_launch":
      return launchSpec(req);

    case "probe_models":
      return probeModels(launchSpec(req));

    case "check_auth": {
      const spec = readLiveSpec(req.configDir);
      if (spec) return { state: "logged_in", account: planName(spec) };
      const synced = req.configDir ? readProviders(path.join(req.configDir, PROVIDERS_FILE)) : [];
      if (synced.length) return { state: "logged_in", account: synced.map(planName).join(", ") };
      return { state: "logged_out", detail: "未配置 API Key" };
    }

    case "read_live": {
      const spec = readLiveSpec(req.configDir);
      if (!spec) return { accounts: [], activeId: "" };
      const account = toAccount(spec, "live");
      return { accounts: [account], activeId: account.user };
    }

    case "parse_account":
      return toAccount(parseCredential(payload.raw), "api-key", payload.alias);

    case "write_live": {
      const spec = normalizeSpec(payload.account?.auth);
      if (!spec) throw new Error("账号里缺少 API Key");
      writePrivateJson(path.join(writableConfigDir(req), ACCOUNT_FILE), { providers: [spec] });
      return { ok: true };
    }

    case "prepare_runtime":
      return bindToProfile(payload.profileDir, normalizeSpec(payload.account?.auth));

    case "prepare_provider_runtime":
      return bindToProfile(payload.profileDir, payload.key?.apiKey ? providerSpec(payload.provider ?? {}, payload.key.apiKey) : null);

    case "sync_providers": {
      const file = path.join(writableConfigDir(req), PROVIDERS_FILE);
      const specs = [];
      const problems = [];
      for (const provider of payload.providers ?? []) {
        if (!provider.targets?.[payload.targetId || "zcode-acp"]) continue;
        const keys = (provider.keys ?? []).filter((key) => key.apiKey);
        const key = keys.find((candidate) => candidate.active) ?? keys[0];
        if (!key) continue;
        try {
          specs.push(providerSpec(provider, key.apiKey));
        } catch (error) {
          problems.push(error.message);
        }
      }
      // Clowder discards the whole save when a sync fails, so nothing may change here either.
      if (problems.length) throw new Error(problems.join("；"));
      // The file belongs to this plugin alone, so it is rewritten (or removed) as a whole.
      if (specs.length) writePrivateJson(file, { providers: specs });
      else fs.rmSync(file, { force: true });
      return { owned: specs.map((spec) => spec.id) };
    }

    default:
      throw new Error(`unsupported action: ${req.action}`);
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const result = await handle(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n");
});
