import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  acpBlocksToOpenCodeParts,
  createTurnEventTranslator,
  mapToolKind,
  splitModelId,
} from "../acp-bridge.mjs";
import { ClowderCodeArtsProviders } from "../codearts-provider-hook.mjs";
import { handle } from "../hook.mjs";
import { parseCodeartsModelsOutput } from "../lib/config.mjs";
import {
  compareVersions,
  deployExtractedFiles,
  detectTargetPlatform,
  extractVersionFromURL,
  managedBinaryPath,
  selectReleaseEntry,
  stateFilePath,
} from "../lib/installer.mjs";
import { fetchCodeArtsQuota, isSignedHostUrl, mapUsageToQuota, signFor } from "../lib/signer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "..");

test("manifest schema and required assets are valid", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "clowder-plugin.json"), "utf8"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, "codearts");
  assert.equal(manifest.kind, "cli-harness");
  assert.equal(manifest.runtime.protocol, "acp");
  assert.equal(manifest.library.mcpFormat, "opencode");
  assert.equal(manifest.accounts.acceptsApiProviders, true);
  assert.equal(manifest.usage.mode, "direct");
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.icon)));
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, manifest.catCafe.avatar)));
});

test("codearts-provider-hook exports only functions and restores enabled_providers", async () => {
  const mod = await import("../codearts-provider-hook.mjs");
  for (const [k, v] of Object.entries(mod)) {
    assert.equal(typeof v, "function", `CodeArts plugin export "${k}" must be a function`);
  }
  const plugin = await ClowderCodeArtsProviders();
  const cfg = {
    provider: { "clowder-deepseek": { name: "DeepSeek" }, magpie: { name: "magpie" } },
    enabled_providers: ["huaweicloud-maas"],
  };
  await plugin.config(cfg);
  assert.deepEqual(cfg.enabled_providers, ["huaweicloud-maas", "clowder-deepseek", "magpie"]);
});

test("signer enforces strict SIGNED_HOSTS allowlist and produces SDK-HMAC-SHA256 header", () => {
  assert.equal(isSignedHostUrl("https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin"), true);
  assert.equal(isSignedHostUrl("https://opengw.developer.huaweicloud.com/api/v1/user/tokens/balance"), true);
  assert.equal(isSignedHostUrl("https://evil.example.com/steal"), false);
  assert.equal(isSignedHostUrl("http://snap-access.cn-north-4.myhuaweicloud.com/insecure"), false);

  const cred = { access_key_id: "AKTEST", secret_access_key: "SKTEST", security_token: "TOKTEST" };
  const headers = signFor(cred, "GET", "https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin");
  const auth = headers.get("authorization") || "";
  assert.match(auth, /^SDK-HMAC-SHA256 Access=AKTEST,SignedHeaders=.*Signature=[0-9a-f]{64}$/);
  assert.equal(headers.get("x-security-token"), "TOKTEST");
  assert.throws(() => signFor(cred, "GET", "https://example.com/leak"), /refusing to sign/);
});

test("mapUsageToQuota maps credit buckets and daily free pool into Clowder windows", () => {
  const stats = {
    code: 0,
    data: {
      package: { package_name_cn: "专业版" },
      end_date: "2026-12-31 23:59:59",
      metrics: [
        { name: "usageBasicPackageCredit", package_credit_amount: 10000, package_credit_remain: 6000 },
        { name: "usageTotalPackageCredit", package_credit_amount: 15000, package_credit_remain: 9000, package_credit_expiring_amount: 500 },
        { name: "usageBonusPackageCredit", package_credit_amount: 5000, package_credit_remain: 3000 },
      ],
    },
  };
  const benefit = { result: { daily_token_limit: 200000, daily_tokens_used: 50000 } };
  const q = mapUsageToQuota(stats, benefit, { now: Date.parse("2026-12-21T02:00:00Z") });
  assert.equal(q.plan, "专业版");
  assert.equal(q.balance, "剩余 9000 积分");
  assert.equal(q.windows.length, 4);
  assert.equal(q.windows[0].name, "总积分");
  assert.equal(q.windows[0].usedPercent, 40);
  assert.match(q.windows[0].display, /500 即将过期/);
  assert.equal(q.windows[3].name, "每日免费额度");
  assert.equal(q.windows[3].usedPercent, 25);
});

test("fetchCodeArtsQuota calls snap-access & opengw via mocked fetcher and handles 401", async () => {
  const cred = {
    access_key_id: "AK1",
    secret_access_key: "SK1",
    security_token: "ST1",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  };
  const okRes = await fetchCodeArtsQuota(cred, async (url) => {
    if (String(url).includes("statistics/plugin")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            package: { package_name_cn: "企业版" },
            metrics: [{ name: "usageTotalPackageCredit", package_credit_amount: 1000, package_credit_remain: 250 }],
          },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ data: { daily_token_limit: 100000, daily_tokens_used: 10000 } }), { status: 200 });
  });
  assert.equal(okRes.markLapsed, false);
  assert.equal(okRes.plan, "企业版");
  assert.equal(okRes.windows.length, 2);

  const lapsedRes = await fetchCodeArtsQuota(cred, async () => new Response("Unauthorized", { status: 401 }));
  assert.equal(lapsedRes.markLapsed, true);
  assert.match(lapsedRes.error, /HTTP 401/);
});

test("ACP bridge event translator handles text deltas, thinking, tool calls, usage, and completion", () => {
  const updates = [];
  const perms = [];
  let doneCount = 0;
  let errText = "";
  const tr = createTurnEventTranslator({
    sessionID: "ses_1",
    modelID: "magpie/glm-5.3",
    emitUpdate: (u) => updates.push(u),
    onPermission: (pid) => perms.push(pid),
    onDone: () => { doneCount += 1; },
    onError: (e) => { errText = e; },
  });

  // User echo should be filtered out
  tr.handleEvent({ type: "message.updated", properties: { info: { id: "u1", role: "user", sessionID: "ses_1" } } });
  tr.handleEvent({ type: "message.part.updated", properties: { part: { id: "p0", messageID: "u1", sessionID: "ses_1", type: "text", text: "hi" } } });
  // Assistant thinking + delta + deduped full text
  tr.handleEvent({ type: "message.part.updated", properties: { part: { id: "p_r", messageID: "a1", sessionID: "ses_1", type: "reasoning", text: "" } } });
  tr.handleEvent({ type: "message.part.delta", properties: { sessionID: "ses_1", messageID: "a1", partID: "p_r", field: "text", delta: "plan" } });
  tr.handleEvent({ type: "message.part.updated", properties: { part: { id: "p_r", messageID: "a1", sessionID: "ses_1", type: "reasoning", text: "plan" } } });
  // Tool call lifecycle
  tr.handleEvent({
    type: "message.part.updated",
    properties: {
      part: { id: "p_t", messageID: "a1", sessionID: "ses_1", type: "tool", tool: "read", callID: "call_1", state: { status: "running", input: { filePath: "a.txt" } } },
    },
  });
  tr.handleEvent({
    type: "message.part.updated",
    properties: {
      part: { id: "p_t", messageID: "a1", sessionID: "ses_1", type: "tool", tool: "read", callID: "call_1", state: { status: "completed", input: { filePath: "a.txt" }, output: "ok" } },
    },
  });
  // Permission request
  tr.handleEvent({ type: "permission.asked", properties: { id: "perm_1", sessionID: "ses_1" } });
  // Text delta + step-finish + idle
  tr.handleEvent({ type: "message.part.updated", properties: { part: { id: "p_txt", messageID: "a1", sessionID: "ses_1", type: "text", text: "" } } });
  tr.handleEvent({ type: "message.part.delta", properties: { sessionID: "ses_1", messageID: "a1", partID: "p_txt", field: "text", delta: "DONE" } });
  tr.handleEvent({
    type: "message.part.updated",
    properties: {
      part: { id: "p_fin", messageID: "a1", sessionID: "ses_1", type: "step-finish", tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 0 } }, cost: 0.01 },
    },
  });
  tr.handleEvent({ type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } });

  assert.equal(errText, "");
  assert.equal(doneCount, 1);
  assert.deepEqual(perms, ["perm_1"]);
  assert.deepEqual(updates.map((u) => u.sessionUpdate), [
    "agent_thought_chunk",
    "tool_call",
    "tool_call_update",
    "agent_message_chunk",
    "usage_update",
  ]);
  assert.equal(updates[0].content.text, "plan");
  assert.equal(updates[3].content.text, "DONE");
  assert.equal(updates[4].inputTokens, 100);
  assert.equal(updates[4].cacheReadTokens, 50);
  assert.equal(mapToolKind("bash"), "execute");
  assert.deepEqual(splitModelId("magpie/group/glm-5.3"), { providerID: "magpie", modelID: "group/glm-5.3" });
  assert.equal(acpBlocksToOpenCodeParts([{ type: "image", mimeType: "image/png", data: "AAAA" }])[0].type, "file");
});

test("hook sync_providers writes provider + whitelist hook and preserves user providers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-test-"));
  try {
    const cfgPath = path.join(tmpDir, "codearts_cli.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ provider: { magpie: { name: "magpie" } }, model: "magpie/auto/glm-5.3" }));

    const res1 = await handle({
      action: "sync_providers",
      configDir: tmpDir,
      pluginDir: PLUGIN_DIR,
      payload: {
        targetId: "codearts",
        prevOwned: [],
        providers: [
          {
            id: "p1",
            preset: "deepseek",
            name: "DeepSeek",
            protocol: "openai-completions",
            baseUrl: "https://api.deepseek.com/v1",
            models: ["deepseek-chat"],
            targets: { codearts: true },
            keys: [{ id: "k1", apiKey: "sk-test-123", active: true }],
          },
        ],
      },
    });
    assert.deepEqual(res1.owned, ["clowder-deepseek"]);
    const after1 = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.ok(after1.provider.magpie);
    assert.equal(after1.provider["clowder-deepseek"].options.apiKey, "sk-test-123");
    assert.ok(Array.isArray(after1.plugin) && after1.plugin.some((p) => p.endsWith("codearts-provider-hook.mjs")));

    // Removing the target cleans up only Clowder-owned provider while keeping magpie intact
    const res2 = await handle({
      action: "sync_providers",
      configDir: tmpDir,
      pluginDir: PLUGIN_DIR,
      payload: { targetId: "codearts", prevOwned: res1.owned, providers: [] },
    });
    assert.deepEqual(res2.owned, []);
    const after2 = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.ok(after2.provider.magpie);
    assert.equal(after2.provider["clowder-deepseek"], undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseCodeartsModelsOutput extracts model IDs and labels cleanly", () => {
  const sample = [
    "model_id                                   model_name",
    "-----------------------------------------------------",
    "huaweicloud-maas/GLM-5.2                   GLM-5.2",
    "huaweicloud-maas/speed                     智速模式",
  ].join("\n");
  const parsed = parseCodeartsModelsOutput(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, "huaweicloud-maas/GLM-5.2");
  assert.equal(parsed[1].label, "智速模式");
});

function makeCodeartsArchive(tmpDir, { version, platform, arch }) {
  const stage = path.join(tmpDir, `stage-${version}`);
  fs.mkdirSync(stage, { recursive: true });
  const isWin = platform === "win32";
  if (isWin) {
    fs.writeFileSync(path.join(stage, "agentkernel.exe"), `MZ-fake-codearts-${version}`, "utf8");
    fs.writeFileSync(path.join(stage, "codearts"), "#!/bin/sh\necho codearts\n", "utf8");
    fs.writeFileSync(path.join(stage, "codearts.cmd"), "@echo off\r\necho codearts\r\n", "utf8");
    fs.writeFileSync(path.join(stage, "win32-x64-@primno+dpapi.node"), "dpapi-x64", "utf8");
    fs.writeFileSync(path.join(stage, "win32-arm64-@primno+dpapi.node"), "dpapi-arm64", "utf8");
    const name = `codearts-install-${version}-win32-${arch}.zip`;
    const out = path.join(tmpDir, name);
    const tarBin = process.platform === "win32" ? "tar.exe" : "tar";
    const r = spawnSync(tarBin, ["-a", "-cf", out, "-C", stage, "."], { windowsHide: true });
    assert.equal(r.status, 0, `create zip fixture failed: ${r.stderr}`);
    return { name, bytes: fs.readFileSync(out) };
  }
  const kernel = path.join(stage, "agentkernel");
  const launcher = path.join(stage, "codearts");
  fs.writeFileSync(kernel, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codearts ${version}"; exit 0; fi\n`, "utf8");
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "$(dirname "$0")/bin/codearts" "$@"\n`, "utf8");
  fs.chmodSync(kernel, 0o755);
  fs.chmodSync(launcher, 0o755);
  const name = `codearts-install-${version}-${platform}-${arch}.tar.gz`;
  const out = path.join(tmpDir, name);
  const r = spawnSync("tar", ["-czf", out, "-C", stage, "agentkernel", "codearts"], { windowsHide: true });
  assert.equal(r.status, 0, `create tar.gz fixture failed: ${r.stderr}`);
  return { name, bytes: fs.readFileSync(out) };
}

test("installer platform detection, version extraction, and version comparison", () => {
  assert.equal(
    extractVersionFromURL("https://codearts-agent-obs-cdn.huaweicloud.com/codearts/cli_tui/latest/codearts-install-26.12.5-darwin-arm64.tar.gz"),
    "26.12.5",
  );
  assert.equal(compareVersions("26.12.5", "26.12.4"), 1);
  assert.equal(compareVersions("26.12.5", "26.12.5"), 0);
  assert.equal(compareVersions("26.12.4", "26.12.10"), -1);

  const linuxMusl = detectTargetPlatform({ platform: "linux", arch: "x64", hasAvx2: false, isMusl: true });
  assert.equal(linuxMusl.osName, "linux");
  assert.deepEqual(linuxMusl.archCandidates.slice(0, 2), ["x64-baseline-musl", "x64-musl"]);

  const darwinRosetta = detectTargetPlatform({ platform: "darwin", arch: "x64", isRosetta: true });
  assert.deepEqual(darwinRosetta.archCandidates, ["arm64"]);

  const hit = selectReleaseEntry(
    [
      { os: "linux", arch: "x64-baseline-musl", url: "https://example.invalid/codearts-install-26.12.5-linux-x64-musl-baseline.tar.gz" },
      { os: "darwin", arch: "arm64", url: "https://example.invalid/codearts-install-26.12.5-darwin-arm64.tar.gz" },
    ],
    linuxMusl,
  );
  assert.equal(hit?.version, "26.12.5");
  assert.equal(hit?.arch, "x64-baseline-musl");
});

test("installer lifecycle: check_latest, install, update (skip & upgrade), install_cli progress, and uninstall preserving user data", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-lifecycle-"));
  const home = path.join(tmp, "home");
  const cfgDir = path.join(home, ".codeartsdoer");
  const installDir = path.join(cfgDir, "installers");
  const rcFile = path.join(home, ".zshrc");
  fs.mkdirSync(path.join(cfgDir, "cli-data"), { recursive: true });
  fs.writeFileSync(rcFile, "# existing zshrc\n", "utf8");
  const userAuth = path.join(cfgDir, "cli-data", "auth.json");
  fs.writeFileSync(userAuth, '{"inferhub-provider":{"type":"oauth"}}', "utf8");
  const hookRef = path.join(PLUGIN_DIR, "codearts-provider-hook.mjs");
  const cfgPath = path.join(cfgDir, "codearts_cli.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ model: "custom/m1", plugin: [hookRef, "/keep/other.mjs"] }), "utf8");

  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const plat = process.platform === "win32" ? "win32" : process.platform;
  let currentPkg = makeCodeartsArchive(tmp, { version: "26.12.5", platform: plat, arch });
  let downloadHits = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/versioninfo.json") {
      const addr = server.address();
      const base = `http://127.0.0.1:${addr.port}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          { os: plat, arch, url: `${base}/${currentPkg.name}` },
          { os: plat, arch: `${arch}-baseline`, url: `${base}/${currentPkg.name}` },
          { os: plat, arch: `${arch}-musl`, url: `${base}/${currentPkg.name}` },
        ]),
      );
      return;
    }
    if (req.url === `/${currentPkg.name}`) {
      downloadHits += 1;
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(currentPkg.bytes);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const env = {
      ...process.env,
      PATH: "",
      Path: "",
      SHELL: "/bin/zsh",
      CODEARTS_PLUGIN_VERSION_URL: `${baseUrl}/versioninfo.json`,
      CODEARTS_PLUGIN_INSTALL_DIR: installDir,
      CODEARTS_PLUGIN_SKIP_DEFAULT_SCAN: "1",
      ...(plat === "win32" ? { CODEARTS_PLUGIN_SKIP_PATH: "1", CODEARTS_PLUGIN_SKIP_PROBE: "1" } : {}),
    };
    const deps = { homeDir: home, env, platform: plat, arch };

    // 1. check_latest
    const latest = await handle({ action: "check_latest", configDir: cfgDir, pluginDir: PLUGIN_DIR }, deps);
    assert.equal(latest.version, "26.12.5");

    // 2. install lifecycle hook downloads & deploys binary + default configs + PATH block
    const ins = await handle({ action: "install", configDir: cfgDir, pluginDir: PLUGIN_DIR }, deps);
    assert.equal(ins.status, "installed");
    assert.equal(ins.managed, true);
    assert.equal(ins.version, "26.12.5");
    assert.equal(fs.existsSync(managedBinaryPath(installDir, plat)), true);
    assert.equal(fs.existsSync(stateFilePath(cfgDir, home)), true);
    assert.equal(fs.existsSync(path.join(cfgDir, "cli-data", "storage", "permission", "config.json")), true);
    assert.equal(fs.existsSync(path.join(cfgDir, "cli-data", "storage", "sandbox", "config.json")), true);
    if (plat !== "win32") {
      assert.match(fs.readFileSync(rcFile, "utf8"), /clowder-codearts-plugin/);
    }
    assert.equal(downloadHits, 1);

    // 3. update lifecycle hook skips re-download when version is unchanged
    const updSame = await handle({ action: "update", configDir: cfgDir, pluginDir: PLUGIN_DIR }, deps);
    assert.equal(updSame.status, "up-to-date");
    assert.equal(downloadHits, 1);

    // 4. update_cli upgrades to newer version and emits progress steps
    currentPkg = makeCodeartsArchive(tmp, { version: "26.12.6", platform: plat, arch });
    const progressSteps = [];
    const updNew = await handle(
      { action: "update_cli", configDir: cfgDir, pluginDir: PLUGIN_DIR },
      { ...deps, onProgress: (pct, step) => progressSteps.push({ pct, step }) },
    );
    assert.equal(updNew.status, "updated");
    assert.equal(updNew.version, "26.12.6");
    assert.equal(downloadHits, 2);
    assert.ok(progressSteps.some((p) => p.pct >= 80));

    // 5. uninstall removes managed installers + PATH block + stale provider hook, preserves user auth/config
    const uni = await handle({ action: "uninstall", configDir: cfgDir, pluginDir: PLUGIN_DIR }, deps);
    assert.equal(uni.status, "uninstalled");
    assert.equal(fs.existsSync(installDir), false);
    assert.equal(fs.existsSync(stateFilePath(cfgDir, home)), false);
    assert.equal(fs.readFileSync(userAuth, "utf8"), '{"inferhub-provider":{"type":"oauth"}}');
    const afterCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.deepEqual(afterCfg.plugin, ["/keep/other.mjs"]);
    if (plat !== "win32") {
      assert.doesNotMatch(fs.readFileSync(rcFile, "utf8"), /clowder-codearts-plugin/);
    }
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("installer reuses pre-existing user codearts and never removes it on uninstall", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-external-"));
  const home = path.join(tmp, "home");
  const cfgDir = path.join(home, ".codeartsdoer");
  const userBinDir = path.join(tmp, "user-bin");
  const managedDir = path.join(cfgDir, "installers");
  fs.mkdirSync(userBinDir, { recursive: true });
  const userBin = path.join(userBinDir, process.platform === "win32" ? "codearts.exe" : "codearts");
  fs.writeFileSync(userBin, "#!/bin/sh\necho 26.12.1\n", "utf8");
  if (process.platform !== "win32") fs.chmodSync(userBin, 0o755);

  try {
    const env = {
      ...process.env,
      PATH: userBinDir,
      Path: userBinDir,
      CODEARTS_PLUGIN_INSTALL_DIR: managedDir,
      CODEARTS_PLUGIN_SKIP_PATH: "1",
      CODEARTS_PLUGIN_SKIP_PROBE: "1",
      CODEARTS_PLUGIN_SKIP_DEFAULT_SCAN: "1",
    };
    const deps = { homeDir: home, env };

    const ins = await handle({ action: "install", configDir: cfgDir, pluginDir: PLUGIN_DIR }, deps);
    assert.equal(ins.status, "reused-existing");
    assert.equal(ins.managed, false);
    assert.equal(fs.existsSync(managedDir), false);

    const uni = await handle({ action: "uninstall", configDir: cfgDir, pluginDir: PLUGIN_DIR }, deps);
    assert.equal(uni.status, "skipped-external");
    assert.equal(fs.existsSync(userBin), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("deployExtractedFiles places Windows binaries and dpapi prebuilds in official layout", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-winlayout-"));
  const extractDir = path.join(tmp, "extract");
  const installDir = path.join(tmp, "installers");
  fs.mkdirSync(path.join(extractDir, "nested"), { recursive: true });
  fs.writeFileSync(path.join(extractDir, "nested", "agentkernel.exe"), "exe");
  fs.writeFileSync(path.join(extractDir, "nested", "codearts"), "sh");
  fs.writeFileSync(path.join(extractDir, "nested", "codearts.cmd"), "cmd");
  fs.writeFileSync(path.join(extractDir, "nested", "win32-x64-@primno+dpapi.node"), "x64node");
  fs.writeFileSync(path.join(extractDir, "nested", "win32-arm64-@primno+dpapi.node"), "arm64node");

  try {
    const deployed = deployExtractedFiles(extractDir, installDir, { platform: "win32" });
    assert.equal(deployed, path.join(installDir, "bin", "codearts.exe"));
    assert.equal(fs.readFileSync(deployed, "utf8"), "exe");
    assert.equal(fs.readFileSync(path.join(installDir, "codearts.cmd"), "utf8"), "cmd");
    assert.equal(fs.readFileSync(path.join(installDir, "bin", "prebuilds", "win32-x64", "@primno+dpapi.node"), "utf8"), "x64node");
    assert.equal(fs.readFileSync(path.join(installDir, "bin", "prebuilds", "win32-arm64", "@primno+dpapi.node"), "utf8"), "arm64node");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("check_auth treats OAuth auth.json with refresh token as logged_in even after short access token expires", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-auth-"));
  try {
    const dataDir = path.join(tmp, "cli-data");
    fs.mkdirSync(dataDir, { recursive: true });
    // Simulate Windows DPAPI-encrypted OAuth auth.json whose 2h access token expired weeks ago, while refresh token is present.
    fs.writeFileSync(
      path.join(dataDir, "auth.json"),
      JSON.stringify({
        "inferhub-provider": {
          type: "oauth",
          access: "AQAAANCMnd8BFdERjHoAwE/encrypted-access",
          refresh: "AQAAANCMnd8BFdERjHoAwE/encrypted-refresh",
          expires: Date.now() - 86_400_000 * 10,
          accountId: JSON.stringify({ domain_id: "dom-1", domain_name: "HIS_CodeAgent", user_name: "l00937164" }),
        },
      }),
    );

    const res = await handle({ action: "check_auth", configDir: tmp, pluginDir: PLUGIN_DIR }, { env: {} });
    assert.equal(res.state, "logged_in");
    assert.equal(res.account, "l00937164");

    // Without refresh token and with expired static token, check_auth reports logged_out (or external provider if configured).
    fs.writeFileSync(
      path.join(dataDir, "auth.json"),
      JSON.stringify({
        "inferhub-provider": {
          type: "oauth",
          access: JSON.stringify({ access_key_id: "AK1", secret_access_key: "SK1" }),
          refresh: "",
          expires: Date.now() - 60_000,
          accountId: JSON.stringify({ user_name: "static-user" }),
        },
      }),
    );
    const expiredStatic = await handle({ action: "check_auth", configDir: tmp, pluginDir: PLUGIN_DIR }, { env: {} });
    assert.equal(expiredStatic.state, "logged_out");

    // Env AK/SK fallback is recognized when auth.json is absent or static-expired.
    const envOk = await handle(
      { action: "check_auth", configDir: tmp, pluginDir: PLUGIN_DIR },
      { env: { CODEARTS_CLI_AK: "AKENV", CODEARTS_CLI_SK: "SKENV" } },
    );
    assert.equal(envOk.state, "logged_in");
    assert.match(envOk.account, /CODEARTS_CLI_AK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("probe_quota and fetch_usage never mark CLI account lapsed due to stale borrowed Magpie or refreshable OAuth credentials", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-quota-"));
  const prevMagpiePath = process.env.MAGPIE_PLUGIN_AUTH_PATH;
  try {
    const dataDir = path.join(tmp, "cli-data");
    fs.mkdirSync(dataDir, { recursive: true });
    const encryptedAuth = {
      "inferhub-provider": {
        type: "oauth",
        access: "AQAAANCMnd8BFdERjHoAwE/encrypted-access",
        refresh: "AQAAANCMnd8BFdERjHoAwE/encrypted-refresh",
        expires: Date.now() - 86_400_000,
        accountId: JSON.stringify({ domain_id: "dom-1", domain_name: "HIS_CodeAgent", user_name: "l00937164" }),
      },
    };
    fs.writeFileSync(path.join(dataDir, "auth.json"), JSON.stringify(encryptedAuth));

    // 1. Stale borrowed Magpie sidecar credential must NOT set markLapsed / lapsed.
    const magpieFile = path.join(tmp, "magpie-plugin-auth.json");
    fs.writeFileSync(
      magpieFile,
      JSON.stringify({
        "codearts#abc": {
          type: "oauth",
          access: JSON.stringify({
            access_key_id: "AK_MAGPIE",
            secret_access_key: "SK_MAGPIE",
            security_token: "ST_MAGPIE",
            domain_id: "dom-1",
            expires_at: new Date(Date.now() - 3600_000).toISOString(),
          }),
          refresh: "rt-magpie",
          expires: Date.now() - 3600_000,
          accountId: "dom-1",
        },
      }),
    );
    process.env.MAGPIE_PLUGIN_AUTH_PATH = magpieFile;

    const probed = await handle({
      action: "probe_quota",
      configDir: tmp,
      pluginDir: PLUGIN_DIR,
      payload: {
        account: {
          user: "l00937164",
          alias: "l00937164",
          profile: { domain_id: "dom-1" },
          auth: encryptedAuth,
        },
      },
    });
    assert.equal(probed.markLapsed, false);
    assert.equal(probed.quota.error, undefined);
    assert.equal(probed.quota.windows.length, 1);
    assert.match(probed.quota.windows[0].display, /已登录/);

    const usage = await handle({ action: "fetch_usage", configDir: tmp, pluginDir: PLUGIN_DIR });
    assert.equal(usage.lapsed, undefined);
    assert.match(usage.error || "", /Magpie/);

    // 2. Borrowed Magpie credential returning HTTP 401 must also NOT mark CLI account lapsed.
    fs.writeFileSync(
      magpieFile,
      JSON.stringify({
        "codearts#abc": {
          type: "oauth",
          access: JSON.stringify({
            access_key_id: "AK_MAGPIE",
            secret_access_key: "SK_MAGPIE",
            security_token: "ST_MAGPIE",
            domain_id: "dom-1",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          expires: Date.now() + 3600_000,
          accountId: "dom-1",
        },
      }),
    );
    const probed401 = await handle(
      {
        action: "probe_quota",
        configDir: tmp,
        pluginDir: PLUGIN_DIR,
        payload: { account: { user: "l00937164", profile: { domain_id: "dom-1" }, auth: encryptedAuth } },
      },
      { fetcher: async () => new Response("Unauthorized", { status: 401 }) },
    );
    assert.equal(probed401.markLapsed, false);

    // 3. Own plaintext OAuth credential WITH refresh_token and expired temporary STS token must NOT mark lapsed.
    const refreshableAuth = {
      "inferhub-provider": {
        type: "oauth",
        access: JSON.stringify({
          access_key_id: "AK_OWN",
          secret_access_key: "SK_OWN",
          security_token: "ST_OWN",
          expires_at: new Date(Date.now() - 60_000).toISOString(),
        }),
        refresh: "rt-own",
        expires: Date.now() - 60_000,
      },
    };
    const probedRefreshable = await handle({
      action: "probe_quota",
      configDir: tmp,
      pluginDir: PLUGIN_DIR,
      payload: { account: { user: "l00937164", auth: refreshableAuth } },
    });
    assert.equal(probedRefreshable.markLapsed, false);
    assert.equal(probedRefreshable.quota.error, undefined);

    // 4. Own static credential WITHOUT refresh_token and expired MUST still mark lapsed.
    const staticExpiredAuth = {
      "inferhub-provider": {
        type: "oauth",
        access: JSON.stringify({
          access_key_id: "AK_STATIC",
          secret_access_key: "SK_STATIC",
          security_token: "ST_STATIC",
          expires_at: new Date(Date.now() - 60_000).toISOString(),
        }),
        refresh: "",
        expires: Date.now() - 60_000,
      },
    };
    const probedStatic = await handle({
      action: "probe_quota",
      configDir: tmp,
      pluginDir: PLUGIN_DIR,
      payload: { account: { user: "static", auth: staticExpiredAuth } },
    });
    assert.equal(probedStatic.markLapsed, true);
  } finally {
    if (prevMagpiePath === undefined) delete process.env.MAGPIE_PLUGIN_AUTH_PATH;
    else process.env.MAGPIE_PLUGIN_AUTH_PATH = prevMagpiePath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("prepare_runtime carries over cli-data/settings.json and lifecycle-update preserves pre-existing external CLI", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ca-iso-"));
  try {
    const cfgDir = path.join(tmp, ".codeartsdoer");
    const dataDir = path.join(cfgDir, "cli-data");
    const profileDir = path.join(tmp, "profile");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ security: { trustedFolders: ["C:\\repo"] } }));

    const res = await handle({
      action: "prepare_runtime",
      configDir: cfgDir,
      pluginDir: PLUGIN_DIR,
      payload: {
        profileDir,
        account: { auth: { "inferhub-provider": { type: "oauth", access: "x" } } },
      },
    });
    assert.equal(fs.existsSync(path.join(res.extraEnv.KERNEL_DATA_DIR, "settings.json")), true);

    // Upgrading from v1.0.0 (no managed state file yet) with pre-existing external CLI must not overwrite it.
    const home = path.join(tmp, "home");
    const userBinDir = path.join(tmp, "user-bin");
    fs.mkdirSync(userBinDir, { recursive: true });
    const userBin = path.join(userBinDir, process.platform === "win32" ? "codearts.exe" : "codearts");
    fs.writeFileSync(userBin, "#!/bin/sh\necho 26.11.21\n", "utf8");
    const upd = await handle(
      { action: "update", configDir: path.join(home, ".codeartsdoer"), pluginDir: PLUGIN_DIR },
      {
        homeDir: home,
        env: {
          ...process.env,
          PATH: userBinDir,
          Path: userBinDir,
          CODEARTS_PLUGIN_INSTALL_DIR: path.join(home, ".codeartsdoer", "installers"),
          CODEARTS_PLUGIN_SKIP_PATH: "1",
          CODEARTS_PLUGIN_SKIP_PROBE: "1",
          CODEARTS_PLUGIN_SKIP_DEFAULT_SCAN: "1",
        },
      },
    );
    assert.equal(upd.status, "reused-existing");
    assert.equal(upd.managed, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
