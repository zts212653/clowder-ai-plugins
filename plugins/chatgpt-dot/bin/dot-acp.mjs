// Short-lived half of the plugin: speaks ACP to Clowder for one turn.
import crypto from "node:crypto";
import readline from "node:readline";
import { ensureDaemon, summon } from "../src/client.mjs";
import { outgoingPrompt } from "../src/prompt.mjs";
import { SETUP_PORT, VERSION } from "../src/state.mjs";

const WAIT_MS = Number(process.env.CLOWDER_DOT_WAIT_MS || 60 * 60_000);
const PROGRESS_MS = Number(process.env.CLOWDER_DOT_PROGRESS_MS || 90_000); // Clowder ends turns that stay silent for 10 minutes, or for 2 after the computer wakes up
const SETUP = `http://127.0.0.1:${SETUP_PORT}`;
const STOPPED = "Dot 后台服务中途停止，请再发一次。";
const turns = new Map();
const resumed = new Set(); // sessions that Clowder goes on with: it sends only what is new in them

const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, sessionUpdate, text) =>
  write({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });

const howToConnect = (setup) =>
  setup
    ? `我现在没有连上 ChatGPT：还没订阅，或者订阅过期了。请在这台电脑的浏览器打开 ${SETUP} ，按页面上的步骤连接，然后再叫我一次。`
    : `我现在没有连上 ChatGPT，连接用的设置页也打不开：${SETUP_PORT} 端口被别的程序占着。请关掉那个程序，过几秒打开 ${SETUP} ，按页面上的步骤连接，然后再叫我一次。`;

async function prompt({ sessionId, prompt: blocks }) {
  const say = (text) => update(sessionId, "agent_message_chunk", text);
  const think = (text) => update(sessionId, "agent_thought_chunk", `${text}\n`);
  const cancel = new AbortController();
  turns.set(sessionId, cancel); // before anything is awaited: a cancel may be right behind
  const timeout = AbortSignal.timeout(WAIT_MS);
  const started = Date.now();
  const progress = setInterval(() => think(`仍在等 dot 回复，已 ${Math.round((Date.now() - started) / 60_000)} 分钟。`), PROGRESS_MS);
  try {
    const text = outgoingPrompt(blocks, process.env.CLOWDER_TOPIC_ID);
    const { setup, version } = await ensureDaemon();
    // Another version may not understand everything it is told, such as that a session was resumed, and messages would be lost.
    if (version !== VERSION) throw new Error("Dot 插件刚更新过，另一个版本的后台还在等上一条答复。等它回来再发一次；不想等就停用再启用插件，那一条会作废。");
    for await (const event of summon({ prompt: text, session: sessionId, resumed: resumed.has(sessionId) }, AbortSignal.any([cancel.signal, timeout]))) {
      if (event.type === "delivered") think("已送达 ChatGPT。dot 一般要十几到三十秒才开始读，这时再给它发消息会打断这一轮。");
      else if (event.type === "read") think("dot 已读到消息，正在处理。");
      else if (event.type === "reply" || event.error === "not_connected") {
        say(event.content ?? howToConnect(setup));
        return { stopReason: "end_turn" };
      } else if (event.error === "session_not_found") {
        // These words make Clowder open a new session and send the topic's full history.
        throw Object.assign(new Error("Session not found: dot has not read all of it"), { code: -32002 });
      } else if (event.error === "connection_changed") throw new Error("等回复的时候，ChatGPT 那边的连接换了或断开了，这条消息作废。请再发一次。");
      else if (event.error.endsWith("callback_not_public")) {
        throw new Error("消息没有送到 ChatGPT：它的域名在这台电脑上解析成了非公网地址，多半是代理软件给了假地址（Fake IP）。让代理软件对 ChatGPT 的域名返回真实地址，或者先关掉它，再发一次。");
      } else throw new Error(`消息没有送到 ChatGPT（${event.error}）。如果反复出现，请打开 ${SETUP} 重新连接。`);
    }
    throw new Error(STOPPED);
  } catch (error) {
    if (cancel.signal.aborted) return { stopReason: "cancelled" };
    if (timeout.aborted) throw new Error(`等了 ${Math.round(WAIT_MS / 60_000)} 分钟，dot 没有回复。请到 ChatGPT 里订阅时用的那个对话看看它停在哪一步。`);
    if (typeof error.code === "string") throw new Error(STOPPED, { cause: error }); // the socket broke
    throw error;
  } finally {
    clearInterval(progress);
    turns.delete(sessionId);
  }
}

async function handle(method, params) {
  switch (method) {
    case "initialize":
      return { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, agentInfo: { name: "chatgpt-dot", version: VERSION }, authMethods: [] };
    case "session/new":
      return { sessionId: crypto.randomUUID() };
    case "session/load":
      resumed.add(params.sessionId); // whether it really can go on is decided on handing over the message: the connection may change until then
      return {};
    case "session/prompt":
      return prompt(params);
    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === "session/cancel") return turns.get(params.sessionId)?.abort();
  if (id === undefined) return;
  handle(method, params ?? {}).then(
    (result) => write({ id, result }),
    // Node's own errors carry strings like "ECONNRESET" here; Clowder ignores a reply whose code is not a number.
    (error) => write({ id, error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message } }),
  );
});
input.on("close", () => {
  for (const turn of turns.values()) turn.abort();
  setTimeout(() => process.exit(0), 50);
});
