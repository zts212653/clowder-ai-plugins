import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  buildCodeartsChildEnv,
  fileExists,
  readJsonObject,
  removeProviderHookInConfig,
  resolveCodeartsBinary,
  resolveCodeartsConfigPath,
  resolveConfigDir,
  writeJsonObject,
} from "./config.mjs";

export const PRIMARY_VERSION_INFO_URL =
  "https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/cli_tui/install_script/codearts_cli_versioninfo_v1.0.json";
export const FALLBACK_VERSION_INFO_URL =
  "https://apsoutheast1-cloudide-marketplace.obs.ap-southeast-1.myhuaweicloud.com/codearts/cli_tui/install_script/codearts_cli_versioninfo_v1.0.json";

const STATE_FILE_NAME = ".clowder-plugin-install.json";
const RC_BEGIN = "# >>> clowder-codearts-plugin >>>";
const RC_END = "# <<< clowder-codearts-plugin <<<";

export function stateFilePath(configDir, homeDir = os.homedir()) {
  const cfg = configDir ? path.resolve(configDir) : path.join(homeDir, ".codeartsdoer");
  return path.join(cfg, STATE_FILE_NAME);
}

export function defaultInstallDir(configDir, homeDir = os.homedir(), env = process.env) {
  if (env.CODEARTS_PLUGIN_INSTALL_DIR && env.CODEARTS_PLUGIN_INSTALL_DIR.trim()) {
    return path.resolve(env.CODEARTS_PLUGIN_INSTALL_DIR.trim());
  }
  const cfg = configDir ? path.resolve(configDir) : path.join(homeDir, ".codeartsdoer");
  return path.join(cfg, "installers");
}

export function managedBinaryPath(installDir, platform = process.platform) {
  return platform === "win32"
    ? path.join(installDir, "bin", "codearts.exe")
    : path.join(installDir, "bin", "codearts");
}

export function candidateVersionInfoURLs(env = process.env) {
  const custom = String(env.CODEARTS_PLUGIN_VERSION_URL || "").trim();
  if (custom) return [custom];
  return [PRIMARY_VERSION_INFO_URL, FALLBACK_VERSION_INFO_URL];
}

function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isInsideDir(targetPath, dirPath, platform = process.platform) {
  if (!targetPath || !dirPath) return false;
  const t = path.resolve(targetPath);
  const d = path.resolve(dirPath);
  const rel = platform === "win32"
    ? path.relative(d.toLowerCase(), t.toLowerCase())
    : path.relative(d, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readState(statePath) {
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeState(statePath, data) {
  writeJsonObject(statePath, data, 0o600);
}

function removeState(statePath) {
  try {
    fs.rmSync(statePath, { force: true });
  } catch {
    // ignore cleanup failure
  }
}

export function extractVersionFromURL(rawURL) {
  const text = String(rawURL || "");
  const m = text.match(/codearts-install-([0-9]+(?:\.[0-9]+)+)/i);
  if (m) return m[1];
  const fallback = text.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
  return fallback ? fallback[1] : "";
}

export function compareVersions(a, b) {
  const pa = String(a || "").trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || "").trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

function detectDarwinRosetta() {
  try {
    const r = spawnSync("sysctl", ["-n", "sysctl.proc_translated"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    return !r.error && r.status === 0 && r.stdout.trim() === "1";
  } catch {
    return false;
  }
}

function detectHasAVX2(platform) {
  try {
    if (platform === "darwin") {
      const r = spawnSync("sysctl", ["-n", "hw.optional.avx2_0"], {
        encoding: "utf8",
        timeout: 3_000,
      });
      if (!r.error && r.status === 0) return r.stdout.trim() === "1";
      return true;
    }
    if (platform === "linux") {
      if (fs.existsSync("/proc/cpuinfo")) {
        const cpuinfo = fs.readFileSync("/proc/cpuinfo", "utf8");
        return /\bavx2\b/i.test(cpuinfo);
      }
      return true;
    }
    if (platform === "win32") {
      const ps = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$k = Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(int f);' -Name K32 -Namespace W32 -PassThru; if ($k::IsProcessorFeaturePresent(40)) { '1' } else { '0' }`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 6_000 },
      );
      if (!ps.error && ps.status === 0) {
        const out = ps.stdout.trim();
        if (out === "0") return false;
        if (out === "1") return true;
      }
      return true;
    }
  } catch {
    // default to modern x64 when probe fails
  }
  return true;
}

function detectLinuxMusl() {
  try {
    if (fs.existsSync("/etc/alpine-release")) return true;
    const r = spawnSync("ldd", ["--version"], { encoding: "utf8", timeout: 3_000 });
    return /musl/i.test(`${r.stdout || ""}\n${r.stderr || ""}`);
  } catch {
    return false;
  }
}

export function detectTargetPlatform({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  hasAvx2,
  isMusl,
  isRosetta,
} = {}) {
  let osName;
  if (platform === "win32") osName = "win32";
  else if (platform === "darwin") osName = "darwin";
  else if (platform === "linux") osName = "linux";
  else throw new Error(`不支持的操作系统: ${platform}`);

  let baseArch = arch;
  if (baseArch === "aarch64") baseArch = "arm64";
  if (baseArch === "x86_64") baseArch = "x64";
  if (osName === "darwin" && baseArch === "x64") {
    const rosetta = typeof isRosetta === "boolean" ? isRosetta : detectDarwinRosetta();
    if (rosetta) baseArch = "arm64";
  }
  if (baseArch !== "x64" && baseArch !== "arm64") {
    throw new Error(`不支持的 CPU 架构: ${platform}/${arch}`);
  }

  const musl = osName === "linux"
    ? (typeof isMusl === "boolean" ? isMusl : detectLinuxMusl())
    : false;
  const needsBaseline = baseArch === "x64"
    ? (env.CODEARTS_PLUGIN_BASELINE === "1"
        ? true
        : (typeof hasAvx2 === "boolean" ? !hasAvx2 : !detectHasAVX2(osName)))
    : false;

  const candidates = [];
  const pushUnique = (v) => {
    if (v && !candidates.includes(v)) candidates.push(v);
  };

  if (baseArch === "x64") {
    if (musl) {
      if (needsBaseline) {
        pushUnique("x64-baseline-musl");
        pushUnique("x64-musl");
      } else {
        pushUnique("x64-musl");
        pushUnique("x64-baseline-musl");
      }
    }
    if (needsBaseline) {
      pushUnique("x64-baseline");
      pushUnique("x64");
    } else {
      pushUnique("x64");
      pushUnique("x64-baseline");
    }
  } else {
    if (musl) pushUnique("arm64-musl");
    pushUnique("arm64");
  }

  return { osName, baseArch, archCandidates: candidates };
}

export function selectReleaseEntry(entries, { osName, archCandidates }) {
  if (!Array.isArray(entries)) return null;
  for (const targetArch of archCandidates) {
    const hit = entries.find(
      (item) =>
        item &&
        typeof item === "object" &&
        String(item.os || "").trim().toLowerCase() === osName &&
        String(item.arch || "").trim().toLowerCase() === targetArch &&
        typeof item.url === "string" &&
        item.url.trim(),
    );
    if (hit) {
      return {
        os: String(hit.os).trim().toLowerCase(),
        arch: String(hit.arch).trim().toLowerCase(),
        url: hit.url.trim(),
        version: extractVersionFromURL(hit.url.trim()),
      };
    }
  }
  return null;
}

function isLoopbackURL(rawURL) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(String(rawURL || ""));
}

async function fetchText(url, { platform = process.platform, env = process.env, fetcher } = {}) {
  if (fetcher || isLoopbackURL(url)) {
    const fn = fetcher || fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fn(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  const curlBin = platform === "win32" ? "curl.exe" : "curl";
  const args = ["-fsSL", "--retry", "2", "--connect-timeout", "10", "--max-time", "25"];
  if (platform === "win32") args.push("--ssl-no-revoke");
  args.push(url);
  const res = spawnSync(curlBin, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    env,
  });
  if (!res.error && res.status === 0 && res.stdout) {
    return res.stdout;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  } catch (err) {
    throw new Error(`请求 ${url} 失败: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLatestReleaseInfo({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  fetcher,
  hasAvx2,
  isMusl,
  isRosetta,
} = {}) {
  const target = detectTargetPlatform({ platform, arch, env, hasAvx2, isMusl, isRosetta });
  const urls = candidateVersionInfoURLs(env);
  const errs = [];
  for (const url of urls) {
    try {
      const raw = await fetchText(url, { platform, env, fetcher });
      const parsed = JSON.parse(raw);
      const entry = selectReleaseEntry(parsed, target);
      if (!entry) {
        throw new Error(`未找到匹配 ${target.osName}/${target.archCandidates[0]} 的安装包`);
      }
      return entry;
    } catch (err) {
      errs.push(`${url}: ${err?.message || err}`);
    }
  }
  throw new Error(`获取 CodeArts CLI 版本清单失败: ${errs.join(" | ")}`);
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function probeRemoteContentLength(url, { platform = process.platform, env = process.env } = {}) {
  try {
    const curlBin = platform === "win32" ? "curl.exe" : "curl";
    const args = ["-fsSI", "--connect-timeout", "8", "--max-time", "12"];
    if (platform === "win32") args.push("--ssl-no-revoke");
    args.push(url);
    const res = spawnSync(curlBin, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      env,
    });
    if (res.error || res.status !== 0) return 0;
    const matches = [...String(res.stdout || "").matchAll(/^content-length:\s*(\d+)/gim)];
    if (matches.length === 0) return 0;
    const n = Number.parseInt(matches[matches.length - 1][1], 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function downloadFileWithProgress(
  url,
  destPath,
  { platform = process.platform, env = process.env, fetcher, onProgress } = {},
) {
  const report = (pct, step) => {
    if (typeof onProgress === "function") onProgress(pct, step);
  };

  if (fetcher || isLoopbackURL(url)) {
    const fn = fetcher || fetch;
    report(20, "正在下载 CodeArts CLI…");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 180_000);
    try {
      const res = await fn(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf);
      report(75, "下载完成，准备解压…");
      return;
    } finally {
      clearTimeout(timer);
    }
  }

  const totalBytes = await probeRemoteContentLength(url, { platform, env });
  const curlBin = platform === "win32" ? "curl.exe" : "curl";
  const args = ["-fsSL", "--retry", "2", "--connect-timeout", "15", "--max-time", "300"];
  if (platform === "win32") args.push("--ssl-no-revoke");
  args.push("-o", destPath, url);

  report(15, totalBytes > 0 ? `正在下载 CodeArts CLI（共 ${formatMB(totalBytes)}）…` : "正在下载 CodeArts CLI…");

  const curlResult = await new Promise((resolve) => {
    let stderr = "";
    const child = spawn(curlBin, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    const poll = setInterval(() => {
      try {
        const size = fs.statSync(destPath).size;
        if (size <= 0) return;
        if (totalBytes > 0) {
          const ratio = Math.min(1, size / totalBytes);
          const pct = Math.min(75, Math.max(16, Math.round(15 + ratio * 60)));
          report(pct, `正在下载 CodeArts CLI（${formatMB(size)} / ${formatMB(totalBytes)}）…`);
        } else {
          report(45, `正在下载 CodeArts CLI（已下载 ${formatMB(size)}）…`);
        }
      } catch {
        // file not created yet
      }
    }, 500);

    child.on("error", (err) => {
      clearInterval(poll);
      resolve({ ok: false, fallbackFetch: true, error: err.message });
    });
    child.on("close", (code) => {
      clearInterval(poll);
      if (code === 0 && fileExists(destPath)) {
        resolve({ ok: true });
      } else {
        resolve({ ok: false, fallbackFetch: false, error: stderr.trim() || `curl exit ${code}` });
      }
    });
  });

  if (curlResult.ok) {
    report(76, "下载完成，准备解压…");
    return;
  }

  if (!curlResult.fallbackFetch) {
    throw new Error(`下载 CodeArts CLI 安装包失败: ${curlResult.error}`);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
    report(76, "下载完成，准备解压…");
  } catch (err) {
    throw new Error(`下载 CodeArts CLI 安装包失败: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}

function findExtractedFile(rootDir, wantedName, { excludeDirName } = {}) {
  const targetLower = wantedName.toLowerCase();
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (excludeDirName && ent.name.toLowerCase() === excludeDirName.toLowerCase()) continue;
        stack.push(full);
      } else if (ent.isFile() && ent.name.toLowerCase() === targetLower) {
        return full;
      }
    }
  }
  return "";
}

function extractArchive(archivePath, extractDir, platform = process.platform) {
  fs.mkdirSync(extractDir, { recursive: true });
  if (archivePath.toLowerCase().endsWith(".zip")) {
    const tarBin = platform === "win32" ? "tar.exe" : "tar";
    const r = spawnSync(tarBin, ["-xf", archivePath, "-C", extractDir], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
    });
    if (!r.error && r.status === 0) return;

    if (platform === "win32") {
      const ps = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 90_000 },
      );
      if (!ps.error && ps.status === 0) return;
      throw new Error(`解压 zip 失败: ${(ps.stderr || r.stderr || "").trim()}`);
    }
    const unzip = spawnSync("unzip", ["-o", archivePath, "-d", extractDir], {
      encoding: "utf8",
      timeout: 60_000,
    });
    if (!unzip.error && unzip.status === 0) return;
    throw new Error(`解压 zip 失败: ${(unzip.stderr || r.stderr || "").trim()}`);
  }

  const r = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`解压 tar.gz 失败: ${(r.stderr || r.error?.message || "").trim()}`);
  }
}

export function deployExtractedFiles(extractDir, installDir, { platform = process.platform } = {}) {
  const parentDir = path.dirname(installDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const stageDir = path.join(parentDir, `.codearts-stage-${process.pid}-${Date.now()}`);
  const binDir = path.join(stageDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  try {
    if (platform === "win32") {
      const agentKernel = findExtractedFile(extractDir, "agentkernel.exe") || findExtractedFile(extractDir, "codearts.exe");
      if (!agentKernel) {
        throw new Error("安装包中未找到 agentkernel.exe / codearts.exe");
      }
      fs.copyFileSync(agentKernel, path.join(binDir, "codearts.exe"));

      const codeartsSh = findExtractedFile(extractDir, "codearts", { excludeDirName: "bin" });
      if (codeartsSh) {
        fs.copyFileSync(codeartsSh, path.join(stageDir, "codearts"));
      }
      const codeartsCmd = findExtractedFile(extractDir, "codearts.cmd");
      if (codeartsCmd) {
        fs.copyFileSync(codeartsCmd, path.join(stageDir, "codearts.cmd"));
      }

      const prebuilds = [
        ["win32-x64-@primno+dpapi.node", path.join(binDir, "prebuilds", "win32-x64", "@primno+dpapi.node")],
        ["win32-arm64-@primno+dpapi.node", path.join(binDir, "prebuilds", "win32-arm64", "@primno+dpapi.node")],
      ];
      for (const [srcName, dstPath] of prebuilds) {
        const found = findExtractedFile(extractDir, srcName);
        if (found) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(found, dstPath);
        }
      }
    } else {
      fs.cpSync(extractDir, stageDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      const rootKernel = path.join(stageDir, "agentkernel");
      const targetBin = path.join(binDir, "codearts");
      if (fileExists(rootKernel)) {
        fs.renameSync(rootKernel, targetBin);
      } else if (!fileExists(targetBin)) {
        const foundKernel = findExtractedFile(stageDir, "agentkernel");
        if (!foundKernel) {
          throw new Error("安装包中未找到 agentkernel 可执行文件");
        }
        fs.renameSync(foundKernel, targetBin);
      }
      fs.chmodSync(targetBin, 0o755);

      const startupScript = path.join(stageDir, "codearts");
      if (fileExists(startupScript)) {
        fs.chmodSync(startupScript, 0o755);
      } else {
        const foundScript = findExtractedFile(stageDir, "codearts", { excludeDirName: "bin" });
        if (foundScript && !samePath(foundScript, targetBin, platform)) {
          fs.copyFileSync(foundScript, startupScript);
          fs.chmodSync(startupScript, 0o755);
        }
      }
    }

    const backupDir = `${installDir}.bak.${process.pid}.${Date.now()}`;
    const hadPrev = fs.existsSync(installDir);
    if (hadPrev) {
      try {
        fs.renameSync(installDir, backupDir);
      } catch {
        fs.rmSync(installDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      }
    }
    try {
      fs.renameSync(stageDir, installDir);
    } catch {
      fs.mkdirSync(installDir, { recursive: true });
      fs.cpSync(stageDir, installDir, { recursive: true, force: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    if (fs.existsSync(backupDir)) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      } catch {
        // best effort cleanup
      }
    }
  } catch (err) {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }

  return managedBinaryPath(installDir, platform);
}

function ensureDefaultRuntimeConfigs(cfgDir) {
  const permPath = path.join(cfgDir, "cli-data", "storage", "permission", "config.json");
  if (!fileExists(permPath)) {
    fs.mkdirSync(path.dirname(permPath), { recursive: true });
    fs.writeFileSync(permPath, '{"bash_mode": "sandbox"}\n', "utf8");
  }
  const sandboxPath = path.join(cfgDir, "cli-data", "storage", "sandbox", "config.json");
  if (!fileExists(sandboxPath)) {
    fs.mkdirSync(path.dirname(sandboxPath), { recursive: true });
    fs.writeFileSync(sandboxPath, '{"network_policy": "deny_all"}\n', "utf8");
  }
  const sandboxRunnerDir = path.join(cfgDir, "cli-data", "sandbox_runner");
  if (fs.existsSync(sandboxRunnerDir)) {
    try {
      fs.rmSync(sandboxRunnerDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

function runWindowsPathPowerShell(script, dir) {
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, CODEARTS_TARGET_DIR: dir },
    },
  );
  if (res.error || res.status !== 0) {
    return { ok: false, output: (res.stderr || res.stdout || "").trim() };
  }
  return { ok: true, output: (res.stdout || "").trim() };
}

function ensureWindowsUserPath(installDir, env = process.env) {
  if (env.CODEARTS_PLUGIN_SKIP_PATH === "1") return false;
  const script = `
$target = $env:CODEARTS_TARGET_DIR
$cur = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @()
if ($cur) { $parts = $cur -split ';' | Where-Object { $_.Trim() -ne '' } }
$normTarget = $target.TrimEnd('\\').ToLowerInvariant()
foreach ($p in $parts) {
  if ($p.Trim().TrimEnd('\\').ToLowerInvariant() -eq $normTarget) {
    Write-Output 'EXISTS'
    exit 0
  }
}
$newPath = if ($parts.Count -gt 0) { ($parts -join ';') + ';' + $target } else { $target }
[Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
Write-Output 'ADDED'
`;
  const r = runWindowsPathPowerShell(script, installDir);
  return r.ok && r.output.includes("ADDED");
}

function removeWindowsUserPath(installDir, env = process.env) {
  if (env.CODEARTS_PLUGIN_SKIP_PATH === "1") return;
  const script = `
$target = $env:CODEARTS_TARGET_DIR
$cur = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $cur) { exit 0 }
$normTarget = $target.TrimEnd('\\').ToLowerInvariant()
$kept = @($cur -split ';' | Where-Object {
  $t = $_.Trim()
  $t -ne '' -and $t.TrimEnd('\\').ToLowerInvariant() -ne $normTarget
})
[Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'User')
`;
  runWindowsPathPowerShell(script, installDir);
}

function ensureUnixUserPath(installDir, homeDir = os.homedir(), env = process.env) {
  if (env.CODEARTS_PLUGIN_SKIP_PATH === "1") return [];
  const pathParts = String(env.PATH || "").split(":").map((s) => s.trim()).filter(Boolean);
  if (pathParts.some((p) => samePath(p, installDir, "linux"))) {
    return [];
  }
  const shellName = path.basename(String(env.SHELL || ""));
  const rcCandidates = [
    path.join(homeDir, ".zshrc"),
    path.join(homeDir, ".bashrc"),
    path.join(homeDir, ".profile"),
  ];
  let targets = rcCandidates.filter((f) => fs.existsSync(f));
  if (shellName === "fish") {
    const fishCfg = path.join(homeDir, ".config", "fish", "config.fish");
    if (!targets.includes(fishCfg)) targets.push(fishCfg);
  }
  if (targets.length === 0) {
    targets = [path.join(homeDir, shellName === "zsh" ? ".zshrc" : ".profile")];
  }
  const modified = [];
  for (const rc of targets) {
    try {
      const prev = fs.existsSync(rc) ? fs.readFileSync(rc, "utf8") : "";
      if (prev.includes(RC_BEGIN) || prev.includes(installDir)) continue;
      fs.mkdirSync(path.dirname(rc), { recursive: true });
      const line = rc.endsWith("config.fish")
        ? `fish_add_path "${installDir}"`
        : `export PATH="${installDir}:$PATH"`;
      const block = `\n${RC_BEGIN}\n${line}\n${RC_END}\n`;
      fs.writeFileSync(rc, `${prev.replace(/\s*$/, "")}${block}`, "utf8");
      modified.push(rc);
    } catch {
      // ignore non-writable rc file
    }
  }
  return modified;
}

function removeUnixUserPath(rcFiles = [], env = process.env) {
  if (env.CODEARTS_PLUGIN_SKIP_PATH === "1") return;
  const blockRe = new RegExp(`\\n?${RC_BEGIN}[\\s\\S]*?${RC_END}\\n?`, "g");
  for (const rc of rcFiles) {
    try {
      if (!fs.existsSync(rc)) continue;
      const prev = fs.readFileSync(rc, "utf8");
      const next = prev.replace(blockRe, "\n").replace(/\n{3,}/g, "\n\n");
      if (next !== prev) {
        fs.writeFileSync(rc, next, "utf8");
      }
    } catch {
      // ignore
    }
  }
}

function probeInstalledVersion(binPath, cfgDir, env = process.env) {
  if (!binPath || env.CODEARTS_PLUGIN_SKIP_PROBE === "1") return "";
  try {
    const childEnv = buildCodeartsChildEnv(env, cfgDir);
    const res = spawnSync(binPath, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 8_000,
      env: childEnv,
    });
    const out = `${res.stdout || ""}\n${res.stderr || ""}`;
    const m = out.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

function findExistingCodeartsBinary({ binPath, installDir, platform, homeDir, env }) {
  const candidates = [];
  if (binPath && String(binPath).trim()) candidates.push(String(binPath).trim());
  if (installDir) {
    candidates.push(managedBinaryPath(installDir, platform));
    candidates.push(path.join(installDir, platform === "win32" ? "codearts.cmd" : "codearts"));
  }
  const envPath = String(env.PATH || env.Path || "");
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of envPath.split(sep)) {
    const clean = dir.trim().replace(/^"|"$/g, "");
    if (!clean) continue;
    for (const ext of exts) {
      candidates.push(path.join(clean, `codearts${ext}`));
    }
  }
  if (homeDir && env.CODEARTS_PLUGIN_SKIP_DEFAULT_SCAN !== "1") {
    if (platform === "win32") {
      candidates.push(
        path.join(homeDir, ".codeartsdoer", "installers", "bin", "codearts.exe"),
        path.join(homeDir, ".codeartsdoer", "installers", "codearts.cmd"),
      );
    } else {
      candidates.push(
        path.join(homeDir, ".codeartsdoer", "installers", "bin", "codearts"),
        path.join(homeDir, ".codeartsdoer", "installers", "codearts"),
        path.join(homeDir, ".local", "bin", "codearts"),
      );
    }
  }
  for (const cand of candidates) {
    if (fileExists(cand)) return path.resolve(cand);
  }
  if (env.CODEARTS_PLUGIN_SKIP_DEFAULT_SCAN !== "1") {
    const fallback = resolveCodeartsBinary("");
    if (fallback && fileExists(fallback)) return path.resolve(fallback);
  }
  return "";
}

export async function checkLatestCodearts(opts = {}) {
  const info = await fetchLatestReleaseInfo(opts);
  if (!info.version) {
    throw new Error(`无法从下载链接解析 CodeArts 最新版本号: ${info.url}`);
  }
  return info;
}

export async function installCodeartsCLI({
  mode = "cli-install", // "lifecycle-install" | "lifecycle-update" | "cli-install" | "cli-update"
  configDir,
  binPath,
  platform = process.platform,
  arch = process.arch,
  homeDir = os.homedir(),
  env = process.env,
  fetcher,
  onProgress,
  hasAvx2,
  isMusl,
  isRosetta,
} = {}) {
  const report = (pct, step) => {
    if (typeof onProgress === "function") onProgress(pct, step);
  };
  const cfgDir = resolveConfigDir(configDir || path.join(homeDir, ".codeartsdoer"));
  const statePath = stateFilePath(cfgDir, homeDir);
  const prev = readState(statePath);
  const installDir = (prev?.managed && prev.installDir)
    ? prev.installDir
    : defaultInstallDir(cfgDir, homeDir, env);
  const targetBin = managedBinaryPath(installDir, platform);

  const existing = findExistingCodeartsBinary({ binPath, installDir, platform, homeDir, env });
  const existingIsManaged = Boolean(prev?.managed && existing && isInsideDir(existing, installDir, platform));

  if ((mode === "lifecycle-install" || mode === "lifecycle-update") && existing && !existingIsManaged) {
    const version = probeInstalledVersion(existing, cfgDir, env);
    writeState(statePath, {
      managed: false,
      binPath: existing,
      version,
      detectedAt: new Date().toISOString(),
    });
    return { status: "reused-existing", managed: false, binPath: existing, version };
  }

  if (mode === "lifecycle-update" && prev && prev.managed === false) {
    return {
      status: "reused-existing",
      managed: false,
      binPath: prev.binPath || existing,
      version: prev.version || "",
    };
  }

  report(8, "正在获取 CodeArts CLI 最新版本信息…");
  const release = await fetchLatestReleaseInfo({
    platform,
    arch,
    env,
    fetcher,
    hasAvx2,
    isMusl,
    isRosetta,
  });

  if (mode === "lifecycle-update" && existingIsManaged && fileExists(targetBin)) {
    const currentVer = probeInstalledVersion(targetBin, cfgDir, env) || prev?.version || "";
    if (currentVer && release.version && compareVersions(release.version, currentVer) <= 0) {
      return {
        status: "up-to-date",
        managed: true,
        binPath: targetBin,
        version: currentVer,
      };
    }
  }

  const archiveExt = release.url.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-codearts-"));
  try {
    const archivePath = path.join(tmpDir, `codearts-${release.os}-${release.arch}${archiveExt}`);
    await downloadFileWithProgress(release.url, archivePath, {
      platform,
      env,
      fetcher,
      onProgress: report,
    });

    report(80, "正在解压安装包…");
    const extractDir = path.join(tmpDir, "extract");
    extractArchive(archivePath, extractDir, platform);

    report(88, "正在部署 CodeArts CLI…");
    const deployedBin = deployExtractedFiles(extractDir, installDir, { platform });
    ensureDefaultRuntimeConfigs(cfgDir);

    let addedToPath = Boolean(prev?.addedToPath);
    let rcFilesModified = Array.isArray(prev?.rcFilesModified) ? [...prev.rcFilesModified] : [];
    if (platform === "win32") {
      if (ensureWindowsUserPath(installDir, env)) {
        addedToPath = true;
      }
    } else {
      const addedRCs = ensureUnixUserPath(installDir, homeDir, env);
      for (const rc of addedRCs) {
        if (!rcFilesModified.includes(rc)) rcFilesModified.push(rc);
      }
      if (rcFilesModified.length > 0) addedToPath = true;
    }

    report(94, "正在校验安装结果…");
    const probedVersion = probeInstalledVersion(deployedBin, cfgDir, env) || release.version || "";
    const keepManaged = mode === "cli-update" && prev && prev.managed === false ? false : true;
    writeState(statePath, {
      managed: keepManaged,
      binPath: deployedBin,
      installDir,
      addedToPath,
      rcFilesModified,
      sourceURL: release.url,
      version: probedVersion,
      installedAt: prev?.installedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    report(100, "安装完成");
    return {
      status: mode === "cli-update" || mode === "lifecycle-update" ? "updated" : "installed",
      managed: keepManaged,
      binPath: deployedBin,
      installDir,
      version: probedVersion,
      addedToPath,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function uninstallCodeartsPlugin({
  configDir,
  pluginDir,
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const cfgDir = resolveConfigDir(configDir || path.join(homeDir, ".codeartsdoer"));
  const cfgPath = resolveCodeartsConfigPath(cfgDir);
  if (fileExists(cfgPath)) {
    const cfg = readJsonObject(cfgPath);
    const providerHookPath = pluginDir ? path.join(pluginDir, "codearts-provider-hook.mjs") : "";
    if (removeProviderHookInConfig(cfg, providerHookPath)) {
      writeJsonObject(cfgPath, cfg, 0o600);
    }
  }

  const statePath = stateFilePath(cfgDir, homeDir);
  const state = readState(statePath);
  if (!state || !state.managed) {
    removeState(statePath);
    return { status: "skipped-external", managed: false };
  }

  const targetDir = state.installDir || defaultInstallDir(cfgDir, homeDir, env);
  if (targetDir && fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  }
  if (state.addedToPath) {
    if (platform === "win32") {
      removeWindowsUserPath(targetDir, env);
    } else {
      removeUnixUserPath(state.rcFilesModified || [], env);
    }
  }
  removeState(statePath);
  return {
    status: "uninstalled",
    managed: true,
    removedDir: targetDir,
  };
}
