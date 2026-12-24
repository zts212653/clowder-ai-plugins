import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { archiveFileName, binaryFileName, handleAction, stateFilePath } from "./hook.mjs";

function makeArchiveFixture(tmpDir, platform, arch) {
  const archiveName = archiveFileName(platform, arch);
  const binName = binaryFileName(platform);
  const stage = path.join(tmpDir, "pkg-stage");
  fs.mkdirSync(stage, { recursive: true });
  const fakeBin = path.join(stage, binName);
  fs.writeFileSync(fakeBin, platform === "win32" ? "MZ-fake-hcloud" : "#!/bin/sh\necho 'Current KooCLI version:3.2.99'\n", "utf8");
  if (platform !== "win32") fs.chmodSync(fakeBin, 0o755);

  const archivePath = path.join(tmpDir, archiveName);
  if (archiveName.endsWith(".zip")) {
    const tarBin = platform === "win32" ? "tar.exe" : "tar";
    const r = spawnSync(tarBin, ["-a", "-cf", archivePath, "-C", stage, binName], { windowsHide: true });
    assert.equal(r.status, 0, `create zip fixture failed: ${r.stderr}`);
  } else {
    const r = spawnSync("tar", ["-czf", archivePath, "-C", stage, binName], { windowsHide: true });
    assert.equal(r.status, 0, `create tar.gz fixture failed: ${r.stderr}`);
  }
  const bytes = fs.readFileSync(archivePath);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  return { archiveName, bytes, sha };
}

test("hcloud hook installs verified archive, updates, and uninstalls managed binary while preserving ~/.hcloud config", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hcloud-hook-test-"));
  const home = path.join(tmp, "home");
  const installDir = path.join(tmp, "managed-bin");
  fs.mkdirSync(path.join(home, ".hcloud"), { recursive: true });
  // Seed user credentials that MUST survive uninstall.
  const userCfg = path.join(home, ".hcloud", "config.json");
  fs.writeFileSync(userCfg, '{"current":"default"}', "utf8");

  const { archiveName, bytes, sha } = makeArchiveFixture(tmp, process.platform, process.arch);

  const server = http.createServer((req, res) => {
    if (req.url === `/${archiveName}`) {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(bytes);
      return;
    }
    if (req.url === `/${archiveName}.sha256`) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`${sha}  ${archiveName}\n`);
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
      HCLOUD_PLUGIN_BASE_URL: baseUrl,
      HCLOUD_PLUGIN_INSTALL_DIR: installDir,
      HCLOUD_PLUGIN_SKIP_PATH: "1",
      HCLOUD_PLUGIN_SKIP_PROBE: "1",
    };

    // 1. Install
    const ins = await handleAction({ action: "install" }, { homeDir: home, env });
    assert.equal(ins.status, "installed");
    assert.equal(ins.managed, true);
    const installedBin = path.join(installDir, binaryFileName());
    assert.equal(fs.existsSync(installedBin), true);
    assert.equal(fs.existsSync(stateFilePath(home)), true);

    // 2. Update
    const upd = await handleAction({ action: "update" }, { homeDir: home, env });
    assert.equal(upd.status, "updated");
    assert.equal(fs.existsSync(installedBin), true);

    // 3. Uninstall removes managed binary + state, keeps ~/.hcloud/config.json intact
    const uni = await handleAction({ action: "uninstall" }, { homeDir: home, env });
    assert.equal(uni.status, "uninstalled");
    assert.equal(fs.existsSync(installedBin), false);
    assert.equal(fs.existsSync(stateFilePath(home)), false);
    assert.equal(fs.readFileSync(userCfg, "utf8"), '{"current":"default"}');
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hcloud hook reuses pre-existing user CLI and never deletes it on uninstall", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hcloud-external-test-"));
  const home = path.join(tmp, "home");
  const userBinDir = path.join(tmp, "user-bin");
  const managedDir = path.join(tmp, "managed-bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(userBinDir, { recursive: true });

  const userBin = path.join(userBinDir, binaryFileName());
  fs.writeFileSync(userBin, "existing-user-binary", "utf8");

  try {
    const env = {
      ...process.env,
      PATH: userBinDir,
      Path: userBinDir,
      HCLOUD_PLUGIN_INSTALL_DIR: managedDir,
      HCLOUD_PLUGIN_SKIP_PATH: "1",
      HCLOUD_PLUGIN_SKIP_PROBE: "1",
    };

    const ins = await handleAction({ action: "install" }, { homeDir: home, env });
    assert.equal(ins.status, "reused-existing");
    assert.equal(ins.managed, false);
    assert.equal(fs.existsSync(managedDir), false);

    const uni = await handleAction({ action: "uninstall" }, { homeDir: home, env });
    assert.equal(uni.status, "skipped-external");
    assert.equal(fs.existsSync(userBin), true, "pre-existing user CLI must never be deleted");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
