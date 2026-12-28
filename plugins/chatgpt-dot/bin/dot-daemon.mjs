// Long-lived half of the plugin: ChatGPT reaches it through the tunnel, Clowder through a private socket.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { DotService } from "../src/service.mjs";
import { setupPage } from "../src/setup-page.mjs";
import { DATA_DIR, DISABLED, isConnected, loadState, MCP_PORT, normalizePublicUrl, sameSecret, saveState, SETUP_PORT, SOCKET, VERSION } from "../src/state.mjs";

const SELF = fileURLToPath(import.meta.url);

if (process.argv.includes("--launch")) {
  // Start the real daemon and leave, so it is nobody's child: Clowder kills the whole tree of a cancelled turn.
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const log = fs.openSync(`${DATA_DIR}/daemon.log`, "a", 0o600);
  spawn(process.execPath, [SELF], { detached: true, cwd: DATA_DIR, stdio: ["ignore", log, log] }).unref();
  process.exit(0);
}

const state = loadState();
const service = new DotService(state);

const json = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(body === null ? undefined : JSON.stringify(body));
};

async function readBody(request, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const guard = (handler) => (request, response) =>
  handler(request, response).catch((error) => {
    if (!response.headersSent) json(response, 400, { error: "request_rejected" });
    else response.destroy();
    if (error.name !== "SyntaxError") console.error(error.message);
  });

const CHATGPT = "https://chatgpt.com";

// Public through the tunnel: one path, one method, token first. Servers send no Origin; a website does, and only ChatGPT's may.
const mcp = http.createServer(guard(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname !== "/mcp") return json(response, 404, { error: "not_found" });
  const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (!sameSecret(url.searchParams.get("token") ?? bearer, state.token)) return json(response, 401, { error: "unauthorized" });
  const { origin = CHATGPT } = request.headers;
  if (origin !== CHATGPT) {
    console.log(new Date().toISOString(), "refused Origin", origin);
    return json(response, 403, { error: "forbidden_origin" });
  }
  if (request.method !== "POST") return json(response, 405, { error: "method_not_allowed" });
  const message = JSON.parse(await readBody(request));
  const { status, body } = await service.rpc(message, request.headers);
  const problem = body?.error?.message ?? (body?.result?.isError ? body.result.structuredContent.reason : undefined);
  console.log(new Date().toISOString(), message?.method, message?.params?.name ?? "", problem ?? "ok");
  json(response, status, body);
}));
mcp.requestTimeout = 30_000;

// This computer only. The Host check stops other websites from reaching it by DNS rebinding.
const setup = http.createServer(guard(async (request, response) => {
  const origin = `http://127.0.0.1:${SETUP_PORT}`;
  if (request.headers.host !== `127.0.0.1:${SETUP_PORT}`) return json(response, 403, { error: "forbidden" });
  let error = "";
  if (request.method === "POST" && request.url === "/public-url") {
    if (request.headers.origin !== origin) return json(response, 403, { error: "forbidden" });
    try {
      state.publicUrl = normalizePublicUrl(new URLSearchParams(await readBody(request)).get("url"));
      saveState(state);
      response.writeHead(303, { location: "/" });
      return response.end();
    } catch (cause) {
      error = cause.message === "Invalid URL" ? "这不是一个有效的网址" : cause.message;
    }
  } else if (request.method !== "GET" || request.url !== "/") {
    return json(response, 404, { error: "not_found" });
  }
  response.writeHead(error ? 400 : 200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
  });
  response.end(setupPage(state, error));
}));

// For the plugin's own processes; the socket sits in a directory only this user can open.
const control = http.createServer(guard(async (request, response) => {
  if (request.url === "/status") {
    return json(response, 200, { version: VERSION, active: service.summons.size, connected: isConnected(state), setup: setup.listening });
  }
  if (request.method === "POST" && request.url === "/shutdown") {
    json(response, 200, {});
    return shutdown();
  }
  if (request.method === "POST" && request.url === "/summon") {
    const turn = JSON.parse(await readBody(request, 8 * 1024 * 1024));
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    const id = service.summon(turn, (event) => {
      response.write(`${JSON.stringify(event)}\n`);
      if (event.type === "reply" || event.type === "error") response.end();
    });
    response.on("close", () => service.close(id)); // answered or cancelled: either way nobody is waiting any more
    return;
  }
  json(response, 404, { error: "not_found" });
}));
control.requestTimeout = 0;

function shutdown() {
  fs.rmSync(SOCKET, { force: true });
  setTimeout(() => process.exit(0), 50);
}
process.on("SIGTERM", shutdown);

// Holding the port is what makes this the only daemon, so the socket may be replaced after that.
mcp.on("error", (error) => {
  console.error(`无法监听 ${MCP_PORT}: ${error.message}`);
  process.exit(1);
});
setup.once("error", (error) => console.error(`设置页无法监听 ${SETUP_PORT}，会一直重试: ${error.message}`));
setup.on("error", () => {});
mcp.listen(MCP_PORT, "127.0.0.1", () => {
  if (fs.existsSync(DISABLED)) {
    console.log(new Date().toISOString(), "插件已停用，后台服务不启动");
    process.exit(0);
  }
  fs.rmSync(SOCKET, { force: true });
  control.listen(SOCKET, () => {
    fs.chmodSync(SOCKET, 0o600);
    setInterval(() => {
      // Without its socket nobody could use or stop this process; without its file the plugin has been deleted, and nobody told it.
      if (fs.existsSync(DISABLED) || !fs.existsSync(SOCKET) || !fs.existsSync(SELF)) shutdown();
      if (!setup.listening) setup.listen(SETUP_PORT, "127.0.0.1"); // another program had the port
    }, 2000);
  });
  setup.listen(SETUP_PORT, "127.0.0.1");
});
