import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FALLBACK_MODELS,
  buildCodeartsChildEnv,
  ensureProviderHookInConfig,
  extractConfiguredModels,
  extractHuaweiCredential,
  hasEnvHuaweiCredential,
  parseAccountMeta,
  parseCodeartsModelsOutput,
  readJsonObject,
  readLocalAuthState,
  readMagpieCodeArtsCredentials,
  renderCodeartsProviderBlock,
  resolveAuthFilePath,
  resolveCodeartsBinary,
  resolveCodeartsConfigPath,
  resolveConfigDir,
  sanitizeSlug,
  shortHash,
  symlinkHostItems,
  writeJsonObject,
} from "./lib/config.mjs";
import { fetchCodeArtsQuota } from "./lib/signer.mjs";
import {
  checkLatestCodearts,
  installCodeartsCLI,
  uninstallCodeartsPlugin,
} from "./lib/installer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function emitStderrProgress(pct, step) {
  process.stderr.write(`PROGRESS:${Math.max(0, Math.min(100, Math.round(pct)))}:${step}\n`);
}

function activeProviderKey(prov) {
  if (!Array.isArray(prov?.keys)) return null;
  const active = prov.keys.find((k) => k.active && k.apiKey);
  return active || prov.keys.find((k) => k.apiKey) || null;
}

function providerSlug(prov) {
  const base = sanitizeSlug(prov.nativeKey || (prov.preset && prov.preset !== "custom" ? prov.preset : prov.id || prov.name));
  return prov.nativeKey ? base : `clowder-${base}`;
}

export async function handle(req, deps = {}) {
  const fetcher = deps.fetcher;
  const quotaFetcher = deps.fetcher || fetch;
  const cfgDir = resolveConfigDir(req.configDir);
  const pluginDir = req.pluginDir || __dirname;
  const providerHookPath = path.join(pluginDir, "codearts-provider-hook.mjs");
  const progress = deps.onProgress || emitStderrProgress;

  switch (req.action) {
    case "install":
      return await installCodeartsCLI({
        mode: "lifecycle-install",
        configDir: cfgDir,
        binPath: req.binPath,
        platform: deps.platform,
        arch: deps.arch,
        homeDir: deps.homeDir,
        env: deps.env,
        fetcher,
        onProgress: deps.onProgress,
      });

    case "update":
      return await installCodeartsCLI({
        mode: "lifecycle-update",
        configDir: cfgDir,
        binPath: req.binPath,
        platform: deps.platform,
        arch: deps.arch,
        homeDir: deps.homeDir,
        env: deps.env,
        fetcher,
        onProgress: deps.onProgress,
      });

    case "uninstall":
      return uninstallCodeartsPlugin({
        configDir: cfgDir,
        pluginDir,
        platform: deps.platform,
        homeDir: deps.homeDir,
        env: deps.env,
      });

    case "check_latest": {
      const info = await checkLatestCodearts({
        platform: deps.platform,
        arch: deps.arch,
        env: deps.env,
        fetcher,
      });
      return { version: info.version, url: info.url };
    }

    case "install_cli":
      return await installCodeartsCLI({
        mode: "cli-install",
        configDir: cfgDir,
        binPath: req.binPath,
        platform: deps.platform,
        arch: deps.arch,
        homeDir: deps.homeDir,
        env: deps.env,
        fetcher,
        onProgress: progress,
      });

    case "update_cli":
      return await installCodeartsCLI({
        mode: "cli-update",
        configDir: cfgDir,
        binPath: req.binPath,
        platform: deps.platform,
        arch: deps.arch,
        homeDir: deps.homeDir,
        env: deps.env,
        fetcher,
        onProgress: progress,
      });

    case "resolve_launch": {
      const codeartsBin = resolveCodeartsBinary(req.binPath);
      if (!codeartsBin) {
        throw new Error("未检测到 CodeArts CLI (codearts)，请在「设置 → CLI 工具」点击下载安装");
      }
      return {
        binary: process.execPath,
        args: [path.join(pluginDir, "acp-bridge.mjs")],
        extraEnv: {
          CLOWDER_CODEARTS_BIN: codeartsBin,
          CLOWDER_CODEARTS_PLUGIN_DIR: pluginDir,
          ...(cfgDir ? { CLOWDER_CODEARTS_CONFIG_DIR: cfgDir } : {}),
        },
      };
    }

    case "check_auth": {
      const local = readLocalAuthState(cfgDir);
      const configured = extractConfiguredModels(cfgDir);
      const envCred = hasEnvHuaweiCredential(deps.env || process.env);
      if (local.present) {
        const name = String(local.meta.user_name || local.meta.domain_name || local.meta.domain_id || "CodeArts").trim();
        if (!local.expired) {
          return { state: "logged_in", account: name };
        }
        if (envCred.present) {
          return { state: "logged_in", account: `${name} · ${envCred.label}` };
        }
        if (configured.providerIds.length > 0) {
          return {
            state: "logged_in",
            account: `${name} · 外部通道(${configured.providerIds.join(", ")})`,
            provider: configured.providerIds[0],
            detail: "华为云官方静态凭据已过期，当前可使用外部模型通道；如需官方模型请运行 codearts auth login",
          };
        }
        return { state: "logged_out", account: name, detail: "华为云登录态已过期，请运行 codearts auth login 重新登录" };
      }
      if (envCred.present) {
        return { state: "logged_in", account: envCred.label };
      }
      if (configured.providerIds.length > 0) {
        return {
          state: "logged_in",
          account: `外部通道 (${configured.providerIds.join(", ")})`,
          provider: configured.providerIds[0],
        };
      }
      return { state: "logged_out", detail: "请运行 codearts auth login 或同步 API 服务商" };
    }

    case "probe_models": {
      const configured = extractConfiguredModels(cfgDir);
      let cliModels = [];
      const bin = resolveCodeartsBinary(req.binPath);
      if (bin) {
        try {
          const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
          const env = buildCodeartsChildEnv(process.env, cfgDir);
          const out = isCmd
            ? execFileSync("cmd.exe", ["/c", bin, "models"], { encoding: "utf8", timeout: 10_000, env, stdio: ["ignore", "pipe", "ignore"] })
            : execFileSync(bin, ["models"], { encoding: "utf8", timeout: 10_000, env, stdio: ["ignore", "pipe", "ignore"] });
          cliModels = parseCodeartsModelsOutput(out);
        } catch {
          // fallback below
        }
      }
      if (cliModels.length === 0) {
        cliModels = FALLBACK_MODELS;
      }

      const seen = new Set();
      const options = [];
      for (const item of [...configured.options, ...cliModels]) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        options.push(item);
      }

      let defaultModel = configured.defaultModel;
      let defaultModelLabel = "";
      if (defaultModel) {
        const hit = options.find((o) => o.id === defaultModel);
        if (hit) {
          hit.isDefault = true;
          defaultModelLabel = hit.label;
        }
      } else if (options.length > 0) {
        defaultModel = options[0].id;
        defaultModelLabel = options[0].label;
      }

      return {
        options,
        defaultModel,
        defaultModelLabel,
        defaultEffortLevels: ["low", "medium", "high", "max"],
      };
    }

    case "read_live": {
      const local = readLocalAuthState(cfgDir);
      if (!local.present) return { accounts: [], activeId: "" };
      const authDoc = readJsonObject(local.authPath);
      const user = String(local.meta.user_name || local.meta.domain_id || `codearts-${shortHash(JSON.stringify(authDoc))}`).trim();
      const alias = String(local.meta.user_name || local.meta.domain_name || user).trim();
      return {
        accounts: [
          {
            user,
            alias,
            plan: local.meta.domain_name || "CodeArts",
            authKind: "oauth",
            source: "live",
            auth: authDoc,
            profile: local.meta,
          },
        ],
        activeId: user,
      };
    }

    case "parse_account": {
      const raw = String(req.payload?.raw || "").trim();
      if (!raw) throw new Error("请粘贴 CodeArts auth.json 或华为云 CodeArts OAuth 凭据 JSON");
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("凭据必须是有效的 JSON 格式（auth.json 或包含 access_key_id 的凭据对象）");
      }
      const cred = extractHuaweiCredential(parsed);
      const entry = parsed["inferhub-provider"] || parsed;
      const meta = parseAccountMeta(entry.accountId);
      if (!cred && !entry.access) {
        throw new Error("未在 JSON 中找到有效的 CodeArts 凭据（需要 inferhub-provider 或 access_key_id/secret_access_key）");
      }
      const authPayload = parsed["inferhub-provider"]
        ? parsed
        : cred
          ? {
              "inferhub-provider": {
                type: "oauth",
                access: JSON.stringify(cred),
                refresh: cred.refresh_token || "",
                expires: cred.expires_at ? Date.parse(cred.expires_at) || 0 : 0,
                accountId: JSON.stringify({
                  domain_id: cred.domain_id || meta.domain_id || "",
                  user_name: cred.user_phone || cred.user_name || meta.user_name || "",
                }),
              },
            }
          : { "inferhub-provider": entry };
      const user = String(
        cred?.user_phone || cred?.user_name || meta.user_name || cred?.domain_id || meta.domain_id || `codearts-${shortHash(raw)}`,
      ).trim();
      return {
        user,
        alias: String(req.payload?.alias || "").trim() || user,
        plan: meta.domain_name || "CodeArts",
        authKind: "oauth",
        source: "oauth",
        auth: authPayload,
        profile: meta,
      };
    }

    case "write_live": {
      const authObj = req.payload?.account?.auth;
      if (!authObj || typeof authObj !== "object") {
        throw new Error("缺少可写入的 CodeArts auth.json 数据");
      }
      const authPath = resolveAuthFilePath(cfgDir);
      const current = readJsonObject(authPath);
      const next = authObj["inferhub-provider"] ? { ...current, ...authObj } : { ...current, "inferhub-provider": authObj };
      writeJsonObject(authPath, next, 0o600);
      return { ok: true };
    }

    case "prepare_runtime": {
      const profileDir = req.payload?.profileDir;
      const authObj = req.payload?.account?.auth;
      if (!profileDir || !authObj) throw new Error("缺少 CodeArts 隔离账号目录或凭据");
      const isoConfigDir = path.join(profileDir, ".codeartsdoer");
      const isoDataDir = path.join(isoConfigDir, "cli-data");
      const isoStateDir = path.join(isoConfigDir, "state");
      fs.mkdirSync(isoDataDir, { recursive: true });
      fs.mkdirSync(isoStateDir, { recursive: true });
      symlinkHostItems(cfgDir, isoConfigDir, ["codearts_cli.json", "AGENTS.md", "skills", "agents", "rule"]);
      symlinkHostItems(path.join(cfgDir, "cli-data"), isoDataDir, ["settings.json"]);
      const authPayload = authObj["inferhub-provider"] ? authObj : { "inferhub-provider": authObj };
      writeJsonObject(path.join(isoDataDir, "auth.json"), authPayload, 0o600);
      return {
        extraEnv: {
          KERNEL_CONFIG_DIR: isoConfigDir,
          KERNEL_DATA_DIR: isoDataDir,
          KERNEL_STATE_DIR: isoStateDir,
          OPENCODE_CONFIG: path.join(isoConfigDir, "codearts_cli.json"),
        },
        watchFile: path.join(isoDataDir, "auth.json"),
      };
    }

    case "sync_providers": {
      const targetId = req.payload?.targetId || "codearts";
      const providers = Array.isArray(req.payload?.providers) ? req.payload.providers : [];
      const prevOwned = Array.isArray(req.payload?.prevOwned) ? req.payload.prevOwned : [];
      const cfgPath = resolveCodeartsConfigPath(cfgDir);

      const desired = new Map();
      for (const prov of providers) {
        if (!prov?.targets || !prov.targets[targetId]) continue;
        const k = activeProviderKey(prov);
        if (!k) continue;
        const slug = providerSlug(prov);
        desired.set(slug, { prov, key: k.apiKey });
      }
      const desiredSlugs = Array.from(desired.keys()).sort();
      if (desiredSlugs.length === 0 && prevOwned.length === 0) {
        return { owned: [] };
      }

      const cfg = readJsonObject(cfgPath);
      if (!cfg.provider || typeof cfg.provider !== "object" || Array.isArray(cfg.provider)) {
        cfg.provider = {};
      }
      for (const oldSlug of prevOwned) {
        if (!desired.has(oldSlug) && Object.prototype.hasOwnProperty.call(cfg.provider, oldSlug)) {
          delete cfg.provider[oldSlug];
        }
      }
      for (const slug of desiredSlugs) {
        const { prov, key } = desired.get(slug);
        cfg.provider[slug] = renderCodeartsProviderBlock(prov, key);
      }
      if (desiredSlugs.length > 0) {
        ensureProviderHookInConfig(cfg, providerHookPath);
      }
      writeJsonObject(cfgPath, cfg, 0o600);
      return { owned: desiredSlugs };
    }

    case "prepare_provider_runtime": {
      const prov = req.payload?.provider;
      const key = req.payload?.key;
      const profileDir = req.payload?.profileDir;
      if (!prov || !key?.apiKey || !profileDir) throw new Error("缺少 API 服务商密钥或隔离目录");
      const isoConfigDir = path.join(profileDir, ".codeartsdoer");
      const isoDataDir = path.join(isoConfigDir, "cli-data");
      const isoStateDir = path.join(isoConfigDir, "state");
      fs.mkdirSync(isoDataDir, { recursive: true });
      fs.mkdirSync(isoStateDir, { recursive: true });
      symlinkHostItems(cfgDir, isoConfigDir, ["AGENTS.md", "skills", "agents", "rule"]);
      symlinkHostItems(path.join(cfgDir, "cli-data"), isoDataDir, ["settings.json"]);

      const baseCfg = readJsonObject(resolveCodeartsConfigPath(cfgDir));
      const slug = providerSlug(prov);
      const nextCfg = {
        ...baseCfg,
        provider: {
          ...(baseCfg.provider && typeof baseCfg.provider === "object" ? baseCfg.provider : {}),
          [slug]: renderCodeartsProviderBlock(prov, key.apiKey),
        },
      };
      ensureProviderHookInConfig(nextCfg, providerHookPath);
      const isoCfgPath = path.join(isoConfigDir, "codearts_cli.json");
      writeJsonObject(isoCfgPath, nextCfg, 0o600);
      return {
        extraEnv: {
          KERNEL_CONFIG_DIR: isoConfigDir,
          KERNEL_DATA_DIR: isoDataDir,
          KERNEL_STATE_DIR: isoStateDir,
          OPENCODE_CONFIG: isoCfgPath,
        },
      };
    }

    case "probe_quota": {
      const acc = req.payload?.account || {};
      const domainId = String(acc?.profile?.domain_id || "").trim();
      let cred = extractHuaweiCredential(acc?.auth);
      let credSource = cred ? "account" : "";
      let accountName = String(acc?.alias || acc?.user || "").trim();
      if (!cred) {
        const local = readLocalAuthState(cfgDir);
        if (local.cred) {
          cred = local.cred;
          credSource = "local";
        }
        if (!accountName) accountName = String(local.meta.user_name || "").trim();
      }
      if (!cred) {
        const magpie = readMagpieCodeArtsCredentials(domainId);
        if (magpie) {
          cred = magpie.cred;
          credSource = "magpie";
          if (!accountName) accountName = magpie.user;
        }
      }
      const nowIso = new Date().toISOString();
      if (!cred) {
        return {
          quota: {
            windows: [{ name: "状态", usedPercent: 0, display: "已登录（本机加密凭据，暂无法直查积分）" }],
            readAt: nowIso,
          },
          markLapsed: false,
        };
      }
      const borrowed = credSource === "magpie";
      const res = await fetchCodeArtsQuota(cred, quotaFetcher, { borrowed });
      if (res.staleReason) {
        const display = borrowed
          ? "已登录（Magpie 临时凭据已过期，刷新 Magpie 后可查积分）"
          : "已登录（临时凭据待 CLI 自动续期，暂无法查积分）";
        return {
          quota: {
            windows: [{ name: "状态", usedPercent: 0, display }],
            readAt: nowIso,
          },
          markLapsed: false,
        };
      }
      return {
        quota: {
          ...(res.plan ? { plan: res.plan } : {}),
          ...(res.balance ? { balance: res.balance } : {}),
          ...(res.until ? { until: res.until } : {}),
          windows: res.windows || [],
          readAt: nowIso,
          ...(res.error ? { error: res.error } : {}),
        },
        markLapsed: !borrowed && Boolean(res.markLapsed),
      };
    }

    case "fetch_usage": {
      const local = readLocalAuthState(cfgDir);
      let cred = local.cred;
      let credSource = cred ? "local" : "";
      let accountName = String(local.meta.user_name || local.meta.domain_name || "").trim();
      if (!cred) {
        const magpie = readMagpieCodeArtsCredentials(String(local.meta.domain_id || ""));
        if (magpie) {
          cred = magpie.cred;
          credSource = "magpie";
          accountName = magpie.user || accountName;
        }
      }
      if (!cred) {
        return {
          provider: "codearts",
          name: "CodeArts",
          ...(accountName ? { account: accountName } : {}),
          windows: [],
          readAt: new Date().toISOString(),
          error: local.present
            ? "本机 CodeArts CLI 凭据为系统加密态；如需展示积分，可在 Magpie 登录 CodeArts 或在猫咖导入凭据"
            : "尚未登录 CodeArts 账号",
        };
      }
      const borrowed = credSource === "magpie";
      const res = await fetchCodeArtsQuota(cred, quotaFetcher, { borrowed });
      return {
        provider: "codearts",
        name: "CodeArts",
        ...(accountName ? { account: accountName } : {}),
        ...(res.plan ? { plan: res.plan } : {}),
        ...(res.balance ? { balance: res.balance } : {}),
        ...(res.until ? { until: res.until } : {}),
        ...(!borrowed && res.markLapsed ? { lapsed: true } : {}),
        windows: res.windows || [],
        readAt: new Date().toISOString(),
        ...(res.error ? { error: res.error } : {}),
      };
    }

    default:
      throw new Error(`unsupported action: ${req.action}`);
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const result = await handle(req);
  process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n");
    process.exit(0);
  });
}
