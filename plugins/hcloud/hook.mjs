#!/usr/bin/env node
/**
 * Lifecycle hook for the Huawei Cloud KooCLI (`hcloud`) Clowder plugin.
 *
 * Protocol: reads one JSON line from stdin, writes one JSON line to stdout.
 * Actions:
 *   - install   : Reuse existing user-installed `hcloud` if present; otherwise download the
 *                 official Huawei Cloud KooCLI archive, verify SHA-256, install into the user's
 *                 native bin directory, register user PATH, and accept initial license prompt.
 *   - update    : Upgrade the CLI binary only if it was installed and managed by this plugin.
 *   - uninstall : Remove the CLI binary and user PATH entry ONLY if installed by this plugin.
 *                 Never deletes user credentials/profiles in `~/.hcloud/`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PRIMARY_BASE_URL = "https://cn-north-4-hdn-koocli.obs.cn-north-4.myhuaweicloud.com/cli/latest";
const FALLBACK_BASE_URL = "https://hwcloudcli.obs.cn-north-1.myhuaweicloud.com/cli/latest";
const RC_BEGIN = "# >>> clowder-hcloud-plugin >>>";
const RC_END = "# <<< clowder-hcloud-plugin <<<";

export function stateFilePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".hcloud", ".clowder-plugin-install.json");
}

export function defaultInstallDir(platform = process.platform, homeDir = os.homedir(), env = process.env) {
  if (env.HCLOUD_PLUGIN_INSTALL_DIR && env.HCLOUD_PLUGIN_INSTALL_DIR.trim()) {
    return path.resolve(env.HCLOUD_PLUGIN_INSTALL_DIR.trim());
  }
  if (platform === "win32") {
    const localAppData = (env.LOCALAPPDATA || "").trim() || path.join(homeDir, "AppData", "Local");
    return path.join(localAppData, "Programs", "hcloud");
  }
  return path.join(homeDir, ".local", "bin");
}

export function binaryFileName(platform = process.platform) {
  return platform === "win32" ? "hcloud.exe" : "hcloud";
}

export function archiveFileName(platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    if (arch === "x64" || arch === "arm64") {
      return "huaweicloud-cli-windows-amd64.zip";
    }
    throw new Error(`Unsupported Windows architecture for KooCLI: ${arch}`);
  }
  if (platform === "darwin") {
    if (arch === "arm64") return "huaweicloud-cli-mac-arm64.tar.gz";
    if (arch === "x64") return "huaweicloud-cli-mac-amd64.tar.gz";
    throw new Error(`Unsupported macOS architecture for KooCLI: ${arch}`);
  }
  if (platform === "linux") {
    if (arch === "arm64") return "huaweicloud-cli-linux-arm64.tar.gz";
    if (arch === "x64") return "huaweicloud-cli-linux-amd64.tar.gz";
    throw new Error(`Unsupported Linux architecture for KooCLI: ${arch}`);
  }
  throw new Error(`Unsupported OS for KooCLI: ${platform}/${arch}`);
}

export function candidateBaseURLs(env = process.env) {
  const custom = (env.HCLOUD_PLUGIN_BASE_URL || "").trim().replace(/\/+$/, "");
  if (custom) return [custom];
  return [PRIMARY_BASE_URL, FALLBACK_BASE_URL];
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
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, statePath);
}

function removeState(statePath) {
  try {
    fs.rmSync(statePath, { force: true });
  } catch {
    // ignore cleanup failure
  }
}

function isExecutableFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function findBinaryInPath(platform = process.platform, env = process.env, extraDirs = []) {
  const name = binaryFileName(platform);
  const dirs = [];
  const rawPath = env.PATH || env.Path || "";
  if (rawPath) {
    dirs.push(...rawPath.split(path.delimiter).map((s) => s.trim()).filter(Boolean));
  }
  dirs.push(...extraDirs);
  const seen = new Set();
  for (const dir of dirs) {
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const cand = path.join(dir, name);
    if (isExecutableFile(cand)) return path.resolve(cand);
  }
  return "";
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex").toLowerCase();
}

function parseExpectedSha256(rawText) {
  const m = String(rawText || "").trim().match(/^([a-fA-F0-9]{64})\b/);
  return m ? m[1].toLowerCase() : "";
}

async function downloadToFile(url, destPath, platform = process.platform) {
  const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(url);
  if (!isLoopback) {
    const curlBin = platform === "win32" ? "curl.exe" : "curl";
    const curlArgs = ["-fsSL", "--retry", "2", "--connect-timeout", "15", "--max-time", "110"];
    if (platform === "win32") {
      curlArgs.push("--ssl-no-revoke");
    }
    curlArgs.push("-o", destPath, url);

    const curlRes = spawnSync(curlBin, curlArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 115_000,
    });
    if (!curlRes.error && curlRes.status === 0 && isExecutableFile(destPath)) {
      return;
    }
  }

  // Fallback (and direct path for loopback URLs) using built-in fetch.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destPath, buf);
  } catch (fetchErr) {
    throw new Error(`下载 ${url} 失败: ${fetchErr.message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function downloadVerifiedArchive(archiveName, tmpDir, platform = process.platform, env = process.env) {
  const bases = candidateBaseURLs(env);
  const archivePath = path.join(tmpDir, archiveName);
  const shaPath = path.join(tmpDir, `${archiveName}.sha256`);
  const errs = [];

  for (const base of bases) {
    const archiveURL = `${base}/${archiveName}`;
    const shaURL = `${archiveURL}.sha256`;
    try {
      await downloadToFile(archiveURL, archivePath, platform);
      let expectedHash = "";
      try {
        await downloadToFile(shaURL, shaPath, platform);
        expectedHash = parseExpectedSha256(fs.readFileSync(shaPath, "utf8"));
      } catch {
        // If checksum file is unavailable on a custom mirror, continue only when explicitly skipped.
        if (env.HCLOUD_PLUGIN_SKIP_SHA256 !== "1") {
          throw new Error(`未能获取校验文件 ${shaURL}`);
        }
      }
      if (expectedHash) {
        const actualHash = sha256File(archivePath);
        if (actualHash !== expectedHash) {
          throw new Error(`SHA-256 校验失败（期望 ${expectedHash.slice(0, 12)}…，实际 ${actualHash.slice(0, 12)}…）`);
        }
      }
      return { archivePath, sourceURL: archiveURL };
    } catch (err) {
      errs.push(`${base}: ${err.message}`);
      try { fs.rmSync(archivePath, { force: true }); } catch {}
      try { fs.rmSync(shaPath, { force: true }); } catch {}
    }
  }
  throw new Error(`下载 KooCLI 安装包失败: ${errs.join(" | ")}`);
}

function findExtractedBinary(rootDir, binName) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.toLowerCase() === binName.toLowerCase()) {
        return full;
      }
    }
  }
  return "";
}

function extractArchive(archivePath, extractDir, platform = process.platform) {
  fs.mkdirSync(extractDir, { recursive: true });
  if (archivePath.endsWith(".zip")) {
    // Windows 10/11 includes bsdtar (tar.exe) which extracts .zip natively without PowerShell overhead.
    const tarBin = platform === "win32" ? "tar.exe" : "tar";
    const r = spawnSync(tarBin, ["-xf", archivePath, "-C", extractDir], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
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
        { encoding: "utf8", windowsHide: true, timeout: 45_000 },
      );
      if (!ps.error && ps.status === 0) return;
      throw new Error(`解压 zip 失败: ${(ps.stderr || r.stderr || "").trim()}`);
    }
    const unzip = spawnSync("unzip", ["-o", archivePath, "-d", extractDir], {
      encoding: "utf8",
      timeout: 30_000,
    });
    if (!unzip.error && unzip.status === 0) return;
    throw new Error(`解压 zip 失败: ${(unzip.stderr || r.stderr || "").trim()}`);
  }

  const r = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`解压 tar.gz 失败: ${(r.stderr || r.error?.message || "").trim()}`);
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
      env: { ...process.env, HCLOUD_TARGET_DIR: dir },
    },
  );
  if (res.error || res.status !== 0) {
    return { ok: false, output: (res.stderr || res.stdout || "").trim() };
  }
  return { ok: true, output: (res.stdout || "").trim() };
}

function ensureWindowsUserPath(installDir, env = process.env) {
  if (env.HCLOUD_PLUGIN_SKIP_PATH === "1") return false;
  const script = `
$target = $env:HCLOUD_TARGET_DIR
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
  if (env.HCLOUD_PLUGIN_SKIP_PATH === "1") return;
  const script = `
$target = $env:HCLOUD_TARGET_DIR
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
  if (env.HCLOUD_PLUGIN_SKIP_PATH === "1") return [];
  const pathParts = (env.PATH || "").split(":").map((s) => s.trim()).filter(Boolean);
  if (pathParts.some((p) => samePath(p, installDir, "linux"))) {
    return [];
  }
  const rcCandidates = [path.join(homeDir, ".zshrc"), path.join(homeDir, ".bashrc"), path.join(homeDir, ".profile")];
  let targets = rcCandidates.filter((f) => fs.existsSync(f));
  if (targets.length === 0) {
    const shellName = path.basename(env.SHELL || "");
    targets = [path.join(homeDir, shellName === "zsh" ? ".zshrc" : ".profile")];
  }
  const block = `\n${RC_BEGIN}\nexport PATH="${installDir}:$PATH"\n${RC_END}\n`;
  const modified = [];
  for (const rc of targets) {
    try {
      const prev = fs.existsSync(rc) ? fs.readFileSync(rc, "utf8") : "";
      if (prev.includes(RC_BEGIN) || prev.includes(installDir)) continue;
      fs.writeFileSync(rc, `${prev.replace(/\s*$/, "")}${block}`, "utf8");
      modified.push(rc);
    } catch {
      // ignore non-writable rc file
    }
  }
  return modified;
}

function removeUnixUserPath(rcFiles = [], env = process.env) {
  if (env.HCLOUD_PLUGIN_SKIP_PATH === "1") return;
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

function probeAndAcceptLicense(binPath, env = process.env) {
  if (env.HCLOUD_PLUGIN_SKIP_PROBE === "1") return "";
  const res = spawnSync(binPath, ["version"], {
    input: "y\n",
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    env,
  });
  const out = `${res.stdout || ""}\n${res.stderr || ""}`;
  const m = out.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : "";
}

async function installOrUpdateBinary({ isUpdate, platform = process.platform, arch = process.arch, homeDir = os.homedir(), env = process.env }) {
  const statePath = stateFilePath(homeDir);
  const prev = readState(statePath);
  const installDir = (prev?.managed && prev.installDir) ? prev.installDir : defaultInstallDir(platform, homeDir, env);
  const managedBinPath = path.join(installDir, binaryFileName(platform));

  const extraDirs = platform === "win32"
    ? [installDir]
    : ["/usr/local/bin", "/opt/homebrew/bin", path.join(homeDir, ".local", "bin"), installDir];
  const existing = findBinaryInPath(platform, env, extraDirs);

  if (existing && !samePath(existing, managedBinPath, platform)) {
    // Respect pre-existing user-installed hcloud; never overwrite or delete it.
    const ver = probeAndAcceptLicense(existing, env);
    writeState(statePath, {
      managed: false,
      binPath: existing,
      version: ver,
      detectedAt: new Date().toISOString(),
    });
    return { status: "reused-existing", managed: false, binPath: existing, version: ver };
  }

  if (isUpdate && prev && prev.managed === false) {
    return { status: "reused-existing", managed: false, binPath: prev.binPath || existing, version: prev.version || "" };
  }

  const archiveName = archiveFileName(platform, arch);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-hcloud-"));
  try {
    const { archivePath, sourceURL } = await downloadVerifiedArchive(archiveName, tmpDir, platform, env);
    const extractDir = path.join(tmpDir, "extract");
    extractArchive(archivePath, extractDir, platform);
    const extractedBin = findExtractedBinary(extractDir, binaryFileName(platform));
    if (!extractedBin) {
      throw new Error(`安装包中未找到 ${binaryFileName(platform)}`);
    }

    fs.mkdirSync(installDir, { recursive: true });
    const stageBin = path.join(installDir, `.${binaryFileName(platform)}.new.${process.pid}`);
    fs.copyFileSync(extractedBin, stageBin);
    if (platform !== "win32") {
      fs.chmodSync(stageBin, 0o755);
    }
    try {
      fs.renameSync(stageBin, managedBinPath);
    } catch {
      fs.copyFileSync(stageBin, managedBinPath);
      try { fs.rmSync(stageBin, { force: true }); } catch {}
    }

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

    const version = probeAndAcceptLicense(managedBinPath, env);
    writeState(statePath, {
      managed: true,
      binPath: managedBinPath,
      installDir,
      addedToPath,
      rcFilesModified,
      sourceURL,
      version,
      installedAt: prev?.installedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return {
      status: isUpdate ? "updated" : "installed",
      managed: true,
      binPath: managedBinPath,
      version,
      addedToPath,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function handleAction(req, opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const homeDir = opts.homeDir || os.homedir();
  const env = opts.env || process.env;
  const action = String(req?.action || "").trim().toLowerCase();

  if (action === "install") {
    return installOrUpdateBinary({ isUpdate: false, platform, arch, homeDir, env });
  }
  if (action === "update") {
    return installOrUpdateBinary({ isUpdate: true, platform, arch, homeDir, env });
  }
  if (action === "uninstall") {
    const statePath = stateFilePath(homeDir);
    const state = readState(statePath);
    if (!state || !state.managed) {
      removeState(statePath);
      return { status: "skipped-external", managed: false };
    }
    const targetBin = state.binPath || path.join(state.installDir || defaultInstallDir(platform, homeDir, env), binaryFileName(platform));
    if (targetBin && fs.existsSync(targetBin)) {
      try { fs.chmodSync(targetBin, 0o755); } catch {}
      fs.rmSync(targetBin, { force: true, maxRetries: 6, retryDelay: 200 });
    }
    const dir = state.installDir || path.dirname(targetBin);
    if (dir && fs.existsSync(dir)) {
      try {
        const remaining = fs.readdirSync(dir);
        if (remaining.length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // leave non-empty directories (e.g. ~/.local/bin) untouched
      }
    }
    if (state.addedToPath) {
      if (platform === "win32") {
        removeWindowsUserPath(dir, env);
      } else {
        removeUnixUserPath(state.rcFilesModified || [], env);
      }
    }
    removeState(statePath);
    return { status: "uninstalled", managed: true, removedBin: targetBin };
  }
  throw new Error(`Unsupported lifecycle action: ${action}`);
}

async function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  const req = trimmed ? JSON.parse(trimmed) : {};
  const result = await handleAction(req);
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
    process.exitCode = 0;
  });
}
