#!/usr/bin/env node
// Zero-dependency stdio ACP (JSON-RPC 2.0) bridge for Huawei Cloud CodeArts CLI.
//
// CodeArts CLI disables the native `acp` subcommand, while preserving OpenCode's
// full headless HTTP + SSE server (`codearts serve`). This bridge translates
// standard ACP requests on stdin/stdout into calls against a dedicated local
// `codearts serve` child process secured with an ephemeral random password, and
// guarantees clean child termination when stdin closes or the bridge exits.

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  buildCodeartsChildEnv,
  ensureProviderHookInConfig,
  readJsonObject,
  resolveCodeartsBinary,
  resolveCodeartsConfigPath,
  resolveConfigDir,
  writeJsonObject,
} from "./lib/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PLUGIN_PATH = path.join(__dirname, "codearts-provider-hook.mjs");
const STARTUP_TIMEOUT_MS = 30_000;

export function mapToolKind(toolName) {
  const t = String(toolName || "").toLowerCase();
  if (t === "read" || t === "glob" || t === "grep" || t === "list" || t === "webfetch") return "read";
  if (t === "edit" || t === "write" || t === "patch" || t === "multiedit") return "edit";
  if (t === "bash" || t === "shell" || t === "terminal") return "execute";
  return "other";
}

export function splitModelId(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const idx = s.indexOf("/");
  if (idx <= 0 || idx >= s.length - 1) return null;
  return { providerID: s.slice(0, idx), modelID: s.slice(idx + 1) };
}

export function acpBlocksToOpenCodeParts(blocks) {
  const parts = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "image" && typeof b.data === "string" && b.data.length > 0) {
      const mime = String(b.mimeType || "image/png");
      parts.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${b.data}`,
      });
    } else if (b.type === "resource" && b.resource?.text) {
      parts.push({ type: "text", text: String(b.resource.text) });
    }
  }
  if (parts.length === 0) {
    parts.push({ type: "text", text: "" });
  }
  return parts;
}

export function extractErrorText(errObj) {
  if (!errObj) return "";
  if (typeof errObj === "string") return errObj.trim();
  const dataMsg = errObj?.data?.message || errObj?.data?.error || "";
  const msg = errObj?.message || errObj?.error || "";
  const name = errObj?.name || "";
  return String(dataMsg || msg || name || "").trim();
}

export function createTurnEventTranslator({ sessionID, modelID, emitUpdate, onPermission, onDone, onError }) {
  const userMessageIDs = new Set();
  const partTypes = new Map();
  const partLengths = new Map();
  const emittedToolStarts = new Set();
  const emittedToolEnds = new Set();
  let assistantError = "";
  let sawActivity = false;
  let finished = false;

  const finish = (errMsg = "") => {
    if (finished) return;
    finished = true;
    const finalErr = errMsg || assistantError;
    if (finalErr) onError(finalErr);
    else onDone();
  };

  const emitChunk = (kind, text) => {
    if (!text) return;
    sawActivity = true;
    emitUpdate({
      sessionUpdate: kind === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk",
      content: { type: "text", text },
    });
  };

  const handleEvent = (ev) => {
    if (finished || !ev || typeof ev !== "object") return;
    const type = ev.type;
    const props = ev.properties || {};
    const evSid = props.sessionID || props.part?.sessionID || props.info?.sessionID || "";
    if (evSid && evSid !== sessionID) return;

    if (type === "message.updated") {
      const info = props.info || {};
      if (info.id && info.role === "user") {
        userMessageIDs.add(info.id);
      } else if (info.role === "assistant") {
        sawActivity = true;
        if (info.error) {
          const msg = extractErrorText(info.error);
          if (msg) assistantError = msg;
        }
      }
      return;
    }

    if (type === "message.part.delta") {
      if (props.messageID && userMessageIDs.has(props.messageID)) return;
      const partID = String(props.partID || "");
      const delta = typeof props.delta === "string" ? props.delta : "";
      if (!partID || !delta) return;
      const pType = partTypes.get(partID) || (props.field === "text" ? "text" : "");
      if (pType !== "text" && pType !== "reasoning") return;
      partLengths.set(partID, (partLengths.get(partID) || 0) + delta.length);
      emitChunk(pType, delta);
      return;
    }

    if (type === "message.part.updated") {
      const part = props.part;
      if (!part || typeof part !== "object") return;
      if (part.messageID && userMessageIDs.has(part.messageID)) return;
      if (part.metadata?.isUserInput) return;
      if (String(part.id || "").endsWith("_codeagent")) return;

      const pType = part.type;
      if (part.id && pType) partTypes.set(part.id, pType);

      if (pType === "text" || pType === "reasoning") {
        const full = typeof part.text === "string" ? part.text : "";
        const prevLen = partLengths.get(part.id) || 0;
        if (full.length > prevLen) {
          partLengths.set(part.id, full.length);
          emitChunk(pType, full.slice(prevLen));
        }
        return;
      }

      if (pType === "tool") {
        sawActivity = true;
        const callId = String(part.callID || part.id || "");
        const state = part.state || {};
        const status = String(state.status || "").toLowerCase();
        const toolName = String(part.tool || "tool");
        const title = String(state.title || toolName);
        const kind = mapToolKind(toolName);

        if ((status === "running" || status === "completed" || status === "error") && !emittedToolStarts.has(callId)) {
          emittedToolStarts.add(callId);
          emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: callId,
            title,
            tool: toolName,
            kind,
            rawInput: state.input ?? {},
          });
        }
        if ((status === "completed" || status === "error") && !emittedToolEnds.has(callId)) {
          emittedToolEnds.add(callId);
          const rawOutput = status === "completed" ? (state.output ?? "") : (state.error || state.output || "tool failed");
          emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            title,
            tool: toolName,
            kind,
            status: status === "completed" ? "completed" : "failed",
            rawOutput,
          });
        }
        return;
      }

      if (pType === "step-finish") {
        const tok = part.tokens || {};
        const cache = tok.cache || {};
        emitUpdate({
          sessionUpdate: "usage_update",
          model: modelID || undefined,
          inputTokens: Number(tok.input || 0),
          outputTokens: Number(tok.output || 0),
          cacheReadTokens: Number(cache.read || 0),
          cacheWriteTokens: Number(cache.write || 0),
          reasoningTokens: Number(tok.reasoning || 0),
          costUsd: Number(part.cost || 0),
        });
        return;
      }
      return;
    }

    if (type === "permission.asked" || type === "permission.updated") {
      const pid = props.id || props.requestID || "";
      if (pid && onPermission) onPermission(pid, evSid || sessionID);
      return;
    }

    if (type === "session.error") {
      const msg = extractErrorText(props.error) || "CodeArts session error";
      finish(msg);
      return;
    }

    if (type === "session.idle") {
      finish();
      return;
    }

    if (type === "session.status") {
      const st = String(props.status?.type || "").toLowerCase();
      if (st === "busy") {
        sawActivity = true;
      } else if (st === "idle" && sawActivity) {
        finish();
      }
    }
  };

  return {
    handleEvent,
    markPosted() {
      sawActivity = true;
    },
    finish,
  };
}

class CodeArtsBridge {
  constructor() {
    this.serverProc = null;
    this.baseUrl = "";
    this.authHeader = "";
    this.password = "";
    this.tempDir = "";
    this.startPromise = null;
    this.sessions = new Map(); // sessionId -> { cwd, modelId, variant }
    this.activeTurn = null; // { sessionId, ac, cancel }
    this.closing = false;
  }

  writeLine(obj) {
    process.stdout.write(JSON.stringify(obj) + "\n");
  }

  replyResult(id, result) {
    this.writeLine({ jsonrpc: "2.0", id, result });
  }

  replyError(id, code, message) {
    this.writeLine({ jsonrpc: "2.0", id, error: { code, message: String(message || "error") } });
  }

  notify(method, params) {
    this.writeLine({ jsonrpc: "2.0", method, params });
  }

  prepareConfigWithHook(configDir) {
    const cfgPath = resolveCodeartsConfigPath(configDir);
    const cfg = readJsonObject(cfgPath);
    const customProviders = Object.keys(cfg.provider || {});
    if (customProviders.length === 0) return null;
    const existingPlugins = Array.isArray(cfg.plugin) ? cfg.plugin : [];
    const normHook = path.resolve(HOOK_PLUGIN_PATH).toLowerCase();
    if (existingPlugins.some((p) => typeof p === "string" && path.resolve(p).toLowerCase() === normHook)) {
      return null;
    }
    // Create an ephemeral config copy with the whitelist-preserving hook enabled
    // so existing user custom providers (e.g. Magpie) work out of the box without
    // mutating the user's ~/.codeartsdoer/codearts_cli.json on read-only runs.
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-codearts-"));
    const tempCfg = path.join(this.tempDir, "codearts_cli.json");
    const cloned = { ...cfg };
    ensureProviderHookInConfig(cloned, HOOK_PLUGIN_PATH);
    writeJsonObject(tempCfg, cloned);
    return tempCfg;
  }

  async ensureServer() {
    if (this.baseUrl && this.serverProc && this.serverProc.exitCode === null) {
      return this.baseUrl;
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startServer().catch((err) => {
      this.startPromise = null;
      throw err;
    });
    return this.startPromise;
  }

  async startServer() {
    const bin = resolveCodeartsBinary(process.env.CLOWDER_CODEARTS_BIN);
    if (!bin) {
      throw new Error("未找到 CodeArts CLI 可执行文件，请先安装 CodeArts CLI");
    }
    const configDir = resolveConfigDir(process.env.CLOWDER_CODEARTS_CONFIG_DIR);
    this.password = crypto.randomBytes(18).toString("hex");
    this.authHeader = "Basic " + Buffer.from(`codearts:${this.password}`).toString("base64");

    const extraEnv = { CODEARTS_SERVER_PASSWORD: this.password };
    const tempCfg = this.prepareConfigWithHook(configDir);
    if (tempCfg) {
      extraEnv.OPENCODE_CONFIG = tempCfg;
    }
    const childEnv = buildCodeartsChildEnv(process.env, configDir, extraEnv);

    const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const spawnBin = isCmd ? "cmd.exe" : bin;
    const spawnArgs = isCmd
      ? ["/c", bin, "serve", "--port", "0", "--hostname", "127.0.0.1"]
      : ["serve", "--port", "0", "--hostname", "127.0.0.1"];

    return new Promise((resolve, reject) => {
      const child = spawn(spawnBin, spawnArgs, {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.serverProc = child;

      let settled = false;
      let logTail = "";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.shutdownServer();
        reject(new Error(`启动 codearts serve 超时（${STARTUP_TIMEOUT_MS / 1000}s）${logTail ? `: ${logTail.slice(-300)}` : ""}`));
      }, STARTUP_TIMEOUT_MS);

      const inspect = (chunk) => {
        const text = chunk.toString("utf8");
        logTail = (logTail + text).slice(-2000);
        if (settled) return;
        const m = /http:\/\/127\.0\.0\.1:\d+/.exec(text);
        if (!m) return;
        settled = true;
        clearTimeout(timer);
        this.baseUrl = m[0];
        resolve(this.baseUrl);
      };

      child.stdout.on("data", inspect);
      child.stderr.on("data", inspect);
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`codearts serve 提前退出 (code=${code})${logTail ? `: ${logTail.slice(-300)}` : ""}`));
        }
      });
    });
  }

  shutdownServer() {
    if (this.activeTurn) {
      try {
        this.activeTurn.ac.abort();
      } catch {
        // ignore
      }
      this.activeTurn = null;
    }
    if (this.serverProc && this.serverProc.exitCode === null) {
      try {
        this.serverProc.kill();
      } catch {
        // ignore
      }
    }
    this.serverProc = null;
    this.baseUrl = "";
    if (this.tempDir) {
      try {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      this.tempDir = "";
    }
  }

  urlFor(endpoint, cwd) {
    const u = new URL(endpoint, this.baseUrl);
    if (cwd) u.searchParams.set("directory", cwd);
    return u.toString();
  }

  async apiJson(method, endpoint, { cwd, body, signal } = {}) {
    const headers = { Authorization: this.authHeader };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.urlFor(endpoint, cwd), {
      method,
      headers,
      body: payload,
      signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`CodeArts HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async fetchSessionModels(cwd) {
    const [cfg, prov] = await Promise.all([
      this.apiJson("GET", "/config", { cwd }).catch(() => ({})),
      this.apiJson("GET", "/provider", { cwd }).catch(() => ({ all: [] })),
    ]);
    const availableModels = [];
    const seen = new Set();
    const all = Array.isArray(prov?.all) ? prov.all : [];
    const connected = new Set(Array.isArray(prov?.connected) ? prov.connected : []);

    for (const p of all) {
      if (!p?.id || !p.models) continue;
      if (connected.size > 0 && !connected.has(p.id)) continue;
      for (const [mid, m] of Object.entries(p.models)) {
        const fullId = `${p.id}/${mid}`;
        if (seen.has(fullId)) continue;
        seen.add(fullId);
        availableModels.push({
          modelId: fullId,
          id: fullId,
          name: String(m?.name || mid),
          description: p.name || p.id,
        });
      }
    }

    let currentModelId = String(cfg?.model || "").trim();
    if (!currentModelId && availableModels.length > 0) {
      currentModelId = availableModels[0].modelId;
    }
    return {
      models: { currentModelId, availableModels },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          currentValue: currentModelId,
          options: availableModels.map((m) => ({
            value: m.modelId,
            name: m.name,
            description: m.description,
          })),
        },
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "thought_level",
          currentValue: "",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ],
        },
      ],
    };
  }

  async autoApprovePermission(permissionId, sessionId, cwd) {
    try {
      await this.apiJson("POST", `/permission/${encodeURIComponent(permissionId)}/reply`, {
        cwd,
        body: { reply: "always" },
      });
      return;
    } catch {
      // Fallback for older OpenCode permission route
    }
    try {
      await this.apiJson("POST", `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`, {
        cwd,
        body: { response: "always" },
      });
    } catch {
      // ignore best-effort fallback error
    }
  }

  async handleRequest(msg) {
    const { id, method, params = {} } = msg;
    try {
      switch (method) {
        case "initialize": {
          await this.ensureServer();
          this.replyResult(id, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
            },
            agentInfo: { name: "codearts-acp-bridge", version: "1.0.0" },
          });
          return;
        }

        case "session/new": {
          await this.ensureServer();
          const cwd = String(params.cwd || process.cwd());
          const sess = await this.apiJson("POST", "/session", {
            cwd,
            body: { title: "Clowder session" },
          });
          if (!sess?.id) throw new Error("CodeArts 未返回 session id");
          const meta = await this.fetchSessionModels(cwd);
          this.sessions.set(sess.id, {
            cwd,
            modelId: meta.models.currentModelId || "",
            variant: "",
          });
          this.replyResult(id, {
            sessionId: sess.id,
            models: meta.models,
            configOptions: meta.configOptions,
          });
          return;
        }

        case "session/load":
        case "session/resume": {
          await this.ensureServer();
          const sid = String(params.sessionId || "").trim();
          const cwd = String(params.cwd || process.cwd());
          if (!sid) throw new Error("missing sessionId");
          const sess = await this.apiJson("GET", `/session/${encodeURIComponent(sid)}`, { cwd });
          if (!sess?.id) throw new Error(`session not found: ${sid}`);
          const meta = await this.fetchSessionModels(cwd);
          this.sessions.set(sid, {
            cwd,
            modelId: meta.models.currentModelId || "",
            variant: "",
          });
          this.replyResult(id, {
            sessionId: sid,
            models: meta.models,
            configOptions: meta.configOptions,
          });
          return;
        }

        case "session/set_model": {
          const sid = String(params.sessionId || "").trim();
          const modelId = String(params.modelId || params.model || "").trim();
          const st = this.sessions.get(sid);
          if (st && modelId) st.modelId = modelId;
          this.replyResult(id, {});
          return;
        }

        case "session/set_mode": {
          this.replyResult(id, {});
          return;
        }

        case "session/set_config_option": {
          const sid = String(params.sessionId || "").trim();
          const optId = String(params.configId || "").trim().toLowerCase();
          const val = String(params.value || "").trim();
          const st = this.sessions.get(sid);
          if (st) {
            if (optId === "model" && val) st.modelId = val;
            if ((optId === "reasoning_effort" || optId === "thought_level" || optId === "variant") && val) {
              st.variant = val;
            }
          }
          this.replyResult(id, {});
          return;
        }

        case "session/prompt": {
          await this.handlePrompt(id, params);
          return;
        }

        default: {
          if (id !== undefined && id !== null) {
            this.replyError(id, -32601, `unsupported method: ${method}`);
          }
        }
      }
    } catch (err) {
      if (id !== undefined && id !== null) {
        this.replyError(id, -32000, err?.message || String(err));
      }
    }
  }

  async handleNotification(msg) {
    if (msg.method === "session/cancel") {
      const sid = String(msg.params?.sessionId || "").trim();
      if (this.activeTurn && (!sid || this.activeTurn.sessionId === sid)) {
        await this.activeTurn.cancel();
      }
    }
  }

  async handlePrompt(id, params) {
    await this.ensureServer();
    const sid = String(params.sessionId || "").trim();
    const st = this.sessions.get(sid) || { cwd: process.cwd(), modelId: "", variant: "" };
    const parts = acpBlocksToOpenCodeParts(params.prompt);
    const parsedModel = splitModelId(st.modelId);

    const ac = new AbortController();
    let settled = false;
    let cancelled = false;

    let resolveTurn;
    let rejectTurn;
    const turnPromise = new Promise((res, rej) => {
      resolveTurn = res;
      rejectTurn = rej;
    });

    const translator = createTurnEventTranslator({
      sessionID: sid,
      modelID: st.modelId,
      emitUpdate: (update) => {
        this.notify("session/update", { sessionId: sid, update });
      },
      onPermission: (permId, permSid) => {
        void this.autoApprovePermission(permId, permSid, st.cwd);
      },
      onDone: () => {
        if (settled) return;
        settled = true;
        ac.abort();
        resolveTurn({ stopReason: cancelled ? "cancelled" : "end_turn" });
      },
      onError: (errMsg) => {
        if (settled) return;
        settled = true;
        ac.abort();
        rejectTurn(new Error(errMsg));
      },
    });

    this.activeTurn = {
      sessionId: sid,
      ac,
      cancel: async () => {
        cancelled = true;
        try {
          await this.apiJson("POST", `/session/${encodeURIComponent(sid)}/abort`, { cwd: st.cwd });
        } catch {
          // ignore abort HTTP errors
        }
        if (!settled) {
          settled = true;
          ac.abort();
          resolveTurn({ stopReason: "cancelled" });
        }
      },
    };

    // Connect SSE stream BEFORE dispatching prompt_async so early events are never missed.
    let sseConnectedResolve;
    const sseConnected = new Promise((r) => {
      sseConnectedResolve = r;
    });
    const sseTask = (async () => {
      const res = await fetch(this.urlFor("/event", st.cwd), {
        headers: { Authorization: this.authHeader, Accept: "text/event-stream" },
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`无法连接 CodeArts 事件流: HTTP ${res.status}`);
      }
      sseConnectedResolve();
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              translator.handleEvent(JSON.parse(raw));
            } catch {
              // ignore non-JSON heartbeat lines
            }
          }
        }
      }
      if (!settled) {
        translator.finish(cancelled ? "" : "CodeArts 事件流意外中断");
      }
    })().catch((err) => {
      sseConnectedResolve();
      if (!settled && !ac.signal.aborted) {
        settled = true;
        rejectTurn(err);
      }
    });

    try {
      await Promise.race([
        sseConnected,
        new Promise((_, rej) => setTimeout(() => rej(new Error("连接 CodeArts 事件流超时")), 10_000)),
      ]);

      const promptBody = {
        parts,
        ...(parsedModel ? { model: parsedModel } : {}),
        ...(st.variant ? { variant: st.variant } : {}),
      };
      await this.apiJson("POST", `/session/${encodeURIComponent(sid)}/prompt_async`, {
        cwd: st.cwd,
        body: promptBody,
      });
      translator.markPosted();

      const result = await turnPromise;
      this.replyResult(id, result);
    } catch (err) {
      if (cancelled) {
        this.replyResult(id, { stopReason: "cancelled" });
      } else {
        this.replyError(id, -32000, err?.message || String(err));
      }
    } finally {
      ac.abort();
      await sseTask.catch(() => {});
      if (this.activeTurn?.ac === ac) this.activeTurn = null;
    }
  }

  run() {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.id !== null) {
        void this.handleRequest(msg);
      } else if (msg.method) {
        void this.handleNotification(msg);
      }
    });

    const exitCleanly = () => {
      if (this.closing) return;
      this.closing = true;
      this.shutdownServer();
      process.exit(0);
    };
    rl.on("close", exitCleanly);
    process.on("SIGINT", exitCleanly);
    process.on("SIGTERM", exitCleanly);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  new CodeArtsBridge().run();
}
