#!/usr/bin/env node
// Downloads the locked sherpa-onnx runtime libs, SenseVoice/Silero models and zh.wav for CI smoke.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--state") out.state = v;
    else if (k === "--work") out.work = v;
    else if (k === "--platform") out.platform = v;
    else if (k === "--asset") out.asset = v;
    else if (k === "--sha") out.sha = v;
  }
  if (!out.state || !out.platform || !out.asset || !out.sha) {
    throw new Error("usage: ci_prepare.mjs --state <dir> --platform <os-arch> --asset <tar.bz2> --sha <hex> [--work <dir>]");
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function download(url, dest, expectSize) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
      const size = fs.statSync(dest).size;
      if (expectSize && size !== expectSize) throw new Error(`size ${size} != ${expectSize}`);
      console.log(`downloaded ${path.basename(dest)} (${size} bytes)`);
      return;
    } catch (err) {
      fs.rmSync(dest, { force: true });
      if (attempt === 3) throw new Error(`download failed ${url}: ${err.message}`);
      await sleep(attempt * 1000);
    }
  }
}

const MM = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07";
const MODELS = [
  [path.join("models", "model.int8.onnx"), `${MM}/model.int8.onnx`, 239233841],
  [path.join("models", "tokens.txt"), `${MM}/tokens.txt`, 315894],
  [path.join("models", "silero_vad.onnx"), "https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx", 1807522],
  ["zh.wav", `${MM}/test_wavs/zh.wav`, 178988],
];

function libFileName(platform) {
  if (platform.startsWith("windows")) return "sherpa-onnx-c-api.dll";
  if (platform.startsWith("darwin")) return "libsherpa-onnx-c-api.dylib";
  return "libsherpa-onnx-c-api.so";
}

const MAC = {
  arm64: ["darwin-arm64", "sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts.tar.bz2", "3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824"],
  x64: ["darwin-amd64", "sherpa-onnx-v2.0.4-osx-x64-shared-no-tts.tar.bz2", "d91a4de138514c454adc7f5c684358e1a8d32b6478ea0ac53529b3ff0e72598c"],
};

async function main() {
  const args = parseArgs(process.argv);
  if (args.platform === "darwin-auto") {
    const m = MAC[process.arch];
    if (!m) throw new Error(`unsupported macOS arch: ${process.arch}`);
    [args.platform, args.asset, args.sha] = m;
  }
  const state = path.resolve(args.state);
  const work = path.resolve(args.work || args.state + "-download");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(work, { recursive: true });

  for (const [rel, url, size] of MODELS) {
    await download(url, path.join(state, rel), size);
  }
  const runtimeUrl = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/${args.asset}`;
  const archive = path.join(work, "runtime.tar.bz2");
  await download(runtimeUrl, archive, 0);
  const extractDir = path.join(work, "extract");
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  const res = spawnSync("tar", ["-xjf", archive, "-C", extractDir], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`tar extract failed: ${res.stderr || res.error}`);
  const tops = fs.readdirSync(extractDir).filter((n) => fs.statSync(path.join(extractDir, n)).isDirectory());
  if (tops.length !== 1) throw new Error(`unexpected runtime archive layout: ${tops}`);
  const srcLib = path.join(extractDir, tops[0], "lib");
  const dstRuntime = path.join(state, "runtime", args.platform);
  const dstLib = path.join(dstRuntime, "lib");
  fs.rmSync(dstRuntime, { recursive: true, force: true });
  fs.mkdirSync(dstRuntime, { recursive: true });
  fs.cpSync(srcLib, dstLib, { recursive: true });
  fs.writeFileSync(path.join(dstRuntime, ".verified"), args.sha, "utf8");
  const need = path.join(dstLib, libFileName(args.platform));
  if (!fs.existsSync(need)) {
    throw new Error(`runtime lib missing after extract: ${need}; lib=${fs.readdirSync(dstLib).join(",")}`);
  }
  fs.rmSync(archive, { force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });
  console.log(`CI prepare OK: state=${state} platform=${args.platform}`);
}

main().catch((err) => {
  console.error("CI PREPARE FAILED:", err.message);
  process.exit(1);
});
