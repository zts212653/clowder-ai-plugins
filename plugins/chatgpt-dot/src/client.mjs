import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { DATA_DIR, DISABLED, MCP_PORT, SOCKET, VERSION } from "./state.mjs";

const DAEMON = fileURLToPath(new URL("../bin/dot-daemon.mjs", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function open(method, path, body, signal) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: SOCKET, method, path, signal }, resolve);
    request.on("error", reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function* lines(response) {
  let buffer = "";
  response.setEncoding("utf8");
  for await (const chunk of response) {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop();
    for (const part of parts) if (part) yield JSON.parse(part);
  }
  if (buffer) yield JSON.parse(buffer);
}

export async function status() {
  const response = await open("GET", "/status", undefined, AbortSignal.timeout(3000));
  for await (const value of lines(response)) return value;
}

const listening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

const requestShutdown = () => open("POST", "/shutdown", undefined, AbortSignal.timeout(3000)).then((response) => response.resume(), () => {});

/**
 * Returns once nothing answers behind the public address any more. The mark is made first and stays until `enable`:
 * a daemon that is only just starting cannot be told to stop, but it looks for the mark as soon as it has the port.
 */
export async function disable() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(DISABLED, "");
  await requestShutdown(); // quicker than waiting for it to notice the mark
  for (let i = 0; i < 50; i++) {
    if (!(await listening(MCP_PORT))) return;
    await sleep(100);
  }
  throw new Error(`${MCP_PORT} 端口还开着：Dot 后台服务没有停下，或者有别的程序占着它。`);
}

export function enable() {
  fs.rmSync(DISABLED, { force: true });
}

async function launch() {
  const names = ["CLOWDER_DOT_HOME", "CLOWDER_DOT_MCP_PORT", "CLOWDER_DOT_SETUP_PORT", "CLOWDER_DOT_SERVER", "HOME", "PATH", "TMPDIR", "LANG"];
  const env = Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DAEMON, "--launch"], { detached: true, stdio: "ignore", env });
    child.on("error", reject);
    child.on("exit", resolve);
  });
}

/**
 * Returns once a daemon of this version runs, or one of another version that is still busy with a turn: look at
 * `version` before handing it anything. Other processes may be starting, replacing or stopping it at the same time,
 * so this looks again after every step.
 */
export async function ensureDaemon() {
  if (process.platform === "win32" || !AbortSignal.any) { // Windows has no Unix sockets
    throw new Error(`Dot 插件只支持 macOS 和 Linux，并且需要 Node 20.3 以上（现在是 ${process.platform}，Node ${process.versions.node}）。`);
  }
  let pause = 0; // rounds until starting one again: the one being replaced may still have held the port
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(DISABLED)) throw new Error("Dot 插件已停用。");
    const current = await status().catch(() => null);
    if (current && (current.version === VERSION || current.active > 0)) return current;
    if (current) await requestShutdown();
    else if (pause-- <= 0) {
      await launch();
      pause = 10;
    }
    await sleep(100);
  }
  throw new Error("Dot 后台服务没有启动，详情见 ~/.clowder-dot/daemon.log");
}

/** Yields delivered / read / reply / error events. Aborting the signal closes the summon. */
export async function* summon(turn, signal) {
  yield* lines(await open("POST", "/summon", turn, signal));
}
