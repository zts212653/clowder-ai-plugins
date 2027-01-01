#!/usr/bin/env node
// Native smoke test for voice-daemon (dynamic sherpa-onnx C API, CGO_ENABLED=0).
// Requires a prepared state dir (models/ + runtime/<platform>/lib + .verified).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const out = { idleSecs: 2 };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[++i];
    if (k === "--daemon") out.daemon = v;
    else if (k === "--state") out.state = v;
    else if (k === "--zh-wav") out.zhWav = v;
    else if (k === "--work") out.work = v;
    else if (k === "--idle-secs") out.idleSecs = Number(v);
  }
  if (!out.daemon || !out.state || !out.zhWav) {
    throw new Error("usage: native_smoke.mjs --daemon <exe> --state <dir> --zh-wav <wav> [--work <dir>] [--idle-secs 2]");
  }
  return out;
}

function wav(secondsOrPcm, extra) {
  const pcm = Buffer.isBuffer(secondsOrPcm)
    ? Buffer.concat([secondsOrPcm, extra ?? Buffer.alloc(0)])
    : Buffer.alloc(Math.round(16000 * secondsOrPcm) * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function readPcm(wavPath) {
  const raw = fs.readFileSync(wavPath);
  let off = 12;
  while (off + 8 <= raw.length) {
    const id = raw.toString("ascii", off, off + 4);
    const size = raw.readUInt32LE(off + 4);
    if (id === "data") return raw.subarray(off + 8, off + 8 + size);
    off += 8 + size + (size % 2);
  }
  throw new Error("no data chunk in " + wavPath);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

async function main() {
  const args = parseArgs(process.argv);
  args.daemon = path.resolve(args.daemon);
  const work = args.work || fs.mkdtempSync(path.join(os.tmpdir(), "voice-smoke-"));
  fs.mkdirSync(work, { recursive: true });
  const state = path.resolve(args.state);
  const zhPcm = readPcm(args.zhWav);
  const zhPath = path.join(work, "zh.wav");
  fs.writeFileSync(zhPath, wav(zhPcm));
  const silences = [];
  for (const sec of [0.25, 0.5, 1.0, 1.5, 2.0, 4.0, 8.0]) {
    const p = path.join(work, `silence-${sec}.wav`);
    fs.writeFileSync(p, wav(sec));
    silences.push({ sec, p });
  }
  const tailPath = path.join(work, "zh-tail3s.wav");
  fs.writeFileSync(tailPath, wav(zhPcm, wav(3.0).subarray(44)));
  const pausePath = path.join(work, "zh-pause1s-zh.wav");
  fs.writeFileSync(pausePath, wav(zhPcm, Buffer.concat([wav(1.0).subarray(44), zhPcm])));

  const endpointPath = path.join(state, "endpoint.json");
  fs.rmSync(endpointPath, { force: true });
  const env = { ...process.env, CLOWDER_PLUGIN_STATE_DIR: state, CLOWDER_VOICE_IDLE: `${args.idleSecs}s` };
  delete env.CLOWDER_PLUGIN_SETTINGS_FILE;
  let logs = "";
  const proc = spawn(args.daemon, [], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (d) => (logs += d));
  proc.stderr.on("data", (d) => (logs += d));
  let exited = false;
  proc.on("exit", () => (exited = true));
  try {
    let endpoint = null;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && !endpoint) {
      if (exited) break;
      try {
        const ep = JSON.parse(fs.readFileSync(endpointPath, "utf8"));
        if (ep.port && ep.token) endpoint = ep;
      } catch {}
      if (!endpoint) await sleep(100);
    }
    assert(endpoint, `endpoint.json not written; logs:\n${logs.slice(-3000)}`);
    const base = `http://127.0.0.1:${endpoint.port}`;
    const call = async (method, p, body) => {
      const start = Date.now();
      const res = await fetch(base + p, {
        method,
        headers: { Authorization: `Bearer ${endpoint.token}`, ...(body ? { "Content-Type": "audio/wav" } : {}) },
        body,
      });
      const raw = Buffer.from(await res.arrayBuffer());
      let json = null;
      try { json = JSON.parse(raw.toString("utf8")); } catch {}
      return { code: res.status, json, raw, elapsed: (Date.now() - start) / 1000 };
    };
    const status = await call("GET", "/status");
    assert(status.code === 200 && status.json?.state === "ready", `status not ready: ${status.code} ${status.raw}`);
    console.log(`status ready: ${status.raw}`);

    const transcribe = async (p, label) => {
      const r = await call("POST", "/transcribe", fs.readFileSync(p));
      console.log(`${label}: HTTP ${r.code} elapsed=${r.elapsed.toFixed(2)}s text=${JSON.stringify(r.json?.text ?? r.raw.toString())}`);
      assert(r.code === 200, `${label} failed: ${r.code} ${r.raw}`);
      return r;
    };

    const cold = await transcribe(zhPath, "zh cold");
    assert(cold.json.text.includes("时间") && cold.json.text.includes("下午"), `zh cold inaccurate: ${cold.json.text}`);
    const warm = await transcribe(zhPath, "zh warm");
    assert(warm.json.text.includes("时间") && warm.json.text.includes("下午"), `zh warm inaccurate: ${warm.json.text}`);
    console.log(`TIMING zh cold=${cold.elapsed.toFixed(2)}s warm=${warm.elapsed.toFixed(2)}s`);

    let empty = 0;
    for (const s of silences) {
      const r = await transcribe(s.p, `silence ${s.sec}s`);
      if (r.json.text === "") empty++;
    }
    console.log(`SILENCE empty=${empty}/${silences.length}`);
    assert(empty === silences.length, "pure silence must return empty text");

    const tail = await transcribe(tailPath, "zh + 3s tail silence");
    assert(tail.json.text.includes("时间") && tail.json.text.includes("下午"), `tail zh inaccurate: ${tail.json.text}`);
    assert(!tail.json.text.includes("그.") && !tail.json.text.includes("그"), `tail silence artifact: ${tail.json.text}`);
    console.log("TAIL_SILENCE clean");

    const pause = await transcribe(pausePath, "zh + 1s silence + zh");
    assert((pause.json.text.match(/下午/g) || []).length >= 2, `pause zh missing second segment: ${pause.json.text}`);
    assert(!pause.json.text.includes("派"), `pause zh clipped onset: ${pause.json.text}`);
    console.log("PAUSE_ONSET clean");

    await sleep((args.idleSecs + 1) * 1000);
    const idle = await transcribe(zhPath, "zh after idle release");
    assert(idle.json.text.includes("时间") && idle.json.text.includes("下午"), `post-idle transcription failed: ${idle.json.text}`);
    console.log("IDLE_RELEASE re-created engine and transcribed");
    console.log("NATIVE SMOKE PASSED");
  } finally {
    if (!exited) {
      proc.kill("SIGTERM");
      const deadline = Date.now() + 5000;
      while (!exited && Date.now() < deadline) await sleep(50);
      if (!exited) proc.kill("SIGKILL");
    }
  }
}

main().catch((err) => {
  console.error("NATIVE SMOKE FAILED:", err.message);
  process.exit(1);
});
