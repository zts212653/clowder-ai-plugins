import crypto from "node:crypto";
import { ARTICLE_TOOL, articleEvent, reportToClowder } from "./article.mjs";
import { ASK_TOOL, ANSWERS_TOOL, Questions } from "./questions.mjs";
import { isConnected, sameSecret, saveState, VERSION } from "./state.mjs";
import { assertCallbackUrl, sendWebhook, signedHeaders, verifyCallback } from "./webhook.mjs";

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DAY = 24 * 60 * 60_000;
const MAX_TTL = 30 * DAY; // ChatGPT gives up renewing after about a day, so renew rarely: the computer may be off just then
const MAX_REPLY = 200_000;
const RECEIPT_MS = 10 * 60_000;
const MAX_ARTICLES = 10; // in 24 hours: each one costs a cat a good deal of reading
const MAX_SESSIONS = 1000; // one that drops off the list only costs sending that topic's full history again
const SERVER_INFO = { name: "Clowder AI dot", version: VERSION };
const eventRef = { type: "string", pattern: "^dot_evt_[a-f0-9]{64}$" };

export const TOOLS = [
  {
    name: "dot_read_source",
    description:
      "Read the message behind a dot.summoned event: what the person asked, plus the recent conversation. Call it once for every event before replying. Local file paths, attached images and `clowder` commands mentioned in it exist only on the person's computer: you cannot open or run them, so say so if your answer depends on one.",
    inputSchema: { type: "object", properties: { event_id: eventRef }, required: ["event_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "dot_reply",
    description:
      "Send your complete, final answer for this event back to the Clowder AI conversation. One reply per event, so finish the work first. Retrying with the same content is safe.",
    inputSchema: {
      type: "object",
      properties: { event_id: eventRef, content: { type: "string", minLength: 1, maxLength: MAX_REPLY, description: "Markdown" } },
      required: ["event_id", "content"],
      additionalProperties: false,
    },
    // All it does is add a message in the person's own app. MCP takes hints that are left out as "destructive" and "open world",
    // and ChatGPT might then hold the answer until someone comes to approve it.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ARTICLE_TOOL,
  ASK_TOOL,
  ANSWERS_TOOL,
];

export const EVENT = {
  name: "dot.summoned",
  description: "Someone in Clowder AI asked this dot for help. Read the source message, do the work, then reply to it.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: { attempt_id: { type: "string" }, pairing_code: { type: "string" } },
    required: ["attempt_id", "pairing_code"],
    additionalProperties: false,
  },
  payloadSchema: { type: "object", properties: { event_id: eventRef }, required: ["event_id"], additionalProperties: false },
};

class RpcError extends Error {
  constructor(code, reason) {
    super(reason);
    this.code = code;
  }
}

export class DotService {
  constructor(state, { send = sendWebhook, report = reportToClowder, now = Date.now, retryMs = 1000 } = {}) {
    Object.assign(this, { state, send, report, now, retryMs, summons: new Map(), answered: new Map() });
    this.questions = new Questions(state, now, this.summons);
  }

  /**
   * Hands a turn to dot and returns its event id right away. Until it is closed, `notify` receives "delivered",
   * "read" and at last "reply" or "error". Open summons always belong to the current subscription.
   * The prompt of a `resumed` session holds only what is new in it.
   */
  summon({ prompt, session, resumed }, notify) {
    const id = `dot_evt_${crypto.randomBytes(32).toString("hex")}`;
    const summon = { prompt, session, resumed, notify, read: false, reply: null };
    this.summons.set(id, summon);
    this.#deliver(id, summon).catch((error) => {
      if (!summon.read) this.#fail(id, error.message); // if dot has read it, it did arrive
    });
    return id;
  }

  /** Nobody waits for this one any more. A reply that did arrive is remembered for a while, in case ChatGPT sends it again. */
  close(id) {
    const reply = this.summons.get(id)?.reply;
    this.summons.delete(id);
    if (reply == null) return;
    this.answered.set(id, reply);
    setTimeout(() => this.answered.delete(id), RECEIPT_MS).unref();
  }

  /** Tells the waiting turn that no answer will come. */
  #fail(id, error) {
    const summon = this.summons.get(id);
    if (!summon || summon.reply !== null) return;
    this.summons.delete(id);
    summon.notify({ type: "error", error });
  }

  /** What was sent to one conversation in ChatGPT is never read or answered by another. */
  #connect(subscription) {
    if (subscription?.id !== this.state.subscription?.id) for (const id of [...this.summons.keys()]) this.#fail(id, "connection_changed");
    this.state.subscription = subscription;
    saveState(this.state);
  }

  /** The subscription lists the sessions in which dot has read everything: only those may be resumed. */
  #markSession(session, read) {
    const sub = this.state.subscription;
    if (!sub) return;
    sub.sessions = sub.sessions.filter((item) => item !== session);
    if (read) sub.sessions = [...sub.sessions, session].slice(-MAX_SESSIONS);
  }

  /** For notes about something that has already happened: failing to write them must not undo it. */
  #note() {
    try {
      saveState(this.state);
    } catch (error) {
      console.error(error);
    }
  }

  async #deliver(id, summon) {
    if (summon.resumed && !this.state.subscription?.sessions.includes(summon.session)) throw new Error("session_not_found");
    this.#markSession(summon.session, false);
    saveState(this.state);
    const body = JSON.stringify({
      eventId: id, name: EVENT.name, timestamp: new Date(this.now()).toISOString(), data: { event_id: id }, cursor: null,
    });
    let failure;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, this.retryMs * attempt));
      if (summon.read || !this.summons.has(id)) return;
      if (!isConnected(this.state, this.now())) throw new Error("not_connected");
      const sub = this.state.subscription;
      try {
        const { status } = await this.send(sub.url, signedHeaders(id, sub, body, this.now()), body);
        if (status >= 200 && status < 300) {
          if (!summon.read && this.summons.has(id)) summon.notify({ type: "delivered" });
          return;
        }
        failure = `HTTP ${status}`;
        if (status < 500 && status !== 408 && status !== 429) break;
      } catch (error) {
        failure = error.message;
      }
    }
    throw new Error(`delivery_failed: ${failure}`);
  }

  /**
   * ChatGPT may repeat a call whose answer it missed, and the answer of Clowder can get lost too. Neither may set a second
   * cat to work, so for a while the same article goes out under the same id, and Clowder takes that in only once.
   */
  async #sendArticle(args) {
    try {
      const event = articleEvent(args);
      const entry = this.#enter(event);
      let result = await this.report(event, entry.id);
      if (result.duplicate && result.deleted) { // the person has deleted that topic since, so this is a new request
        entry.key = null;
        result = await this.report(event, this.#enter(event).id);
      }
      const { duplicate, topic, action, reason } = result;
      const called = action === "woken" || action === "steered";
      return { delivered: true, duplicate, topic, cat_called: called, ...(!called && !duplicate && { reason }) };
    } catch (error) {
      return { delivered: false, reason: error.message };
    }
  }

  /**
   * Written down before it goes out, and never taken back: a refusal speaks for the last try only, and a cat may be
   * reading because of an earlier one. So what did not arrive counts as well.
   */
  #enter(event) {
    const now = this.now();
    const key = crypto.createHash("sha256").update(JSON.stringify(event)).digest("hex");
    const articles = (this.state.articles ?? []).filter(({ at }) => at > now - DAY);
    let entry = articles.find((item) => item.key === key && item.at > now - RECEIPT_MS);
    if (!entry) {
      if (articles.length >= MAX_ARTICLES) throw new Error(`${MAX_ARTICLES} articles in 24 hours is the limit, and it has been reached.`);
      articles.push((entry = { id: crypto.randomUUID(), key }));
    }
    entry.at = now; // the time runs from the last try
    try {
      saveState({ ...this.state, articles });
    } catch (error) {
      console.error(error);
      throw new Error("It could not be written down on the person's computer, so it was not sent.");
    }
    this.state.articles = articles;
    return entry;
  }

  #open(args) {
    const summon = this.summons.get(args?.event_id);
    if (!summon) throw new RpcError(-32000, "summon_closed_or_unknown");
    return summon;
  }

  #call(name, args) {
    if (name === "dot_read_source") {
      const summon = this.#open(args);
      if (!summon.read) {
        summon.read = true;
        summon.notify({ type: "read" });
        this.#markSession(summon.session, true);
        this.#note();
      }
      return { event_id: args.event_id, source: summon.prompt };
    }
    if (name === "dot_reply") {
      if (this.answered.has(args?.event_id) && this.answered.get(args.event_id) === args.content) return { delivered: true, duplicate: true };
      const summon = this.#open(args);
      const content = args.content;
      if (typeof content !== "string" || !content.trim() || content.length > MAX_REPLY) throw new RpcError(-32602, "invalid_content");
      if (!summon.read) throw new RpcError(-32000, "read_source_first");
      if (summon.reply !== null && summon.reply !== content) throw new RpcError(-32000, "already_replied");
      const duplicate = summon.reply !== null;
      if (!duplicate) {
        summon.reply = content;
        summon.notify({ type: "reply", content });
        this.state.lastReplyAt = this.now();
        this.#note();
      }
      return { delivered: true, duplicate };
    }
    if (name === ARTICLE_TOOL.name) return this.#sendArticle(args);
    if (name === ASK_TOOL.name) return this.questions.call(ASK_TOOL, args);
    if (name === ANSWERS_TOOL.name) return this.questions.call(ANSWERS_TOOL, args);
    throw new RpcError(-32602, "unknown_tool");
  }

  /** The pairing that this request proves it holds: a fresh one, or the live subscription renewing itself. */
  #pairing(args, url) {
    const holds = (item) => item && item.attemptId === args?.attempt_id && sameSecret(item.code, args?.pairing_code);
    const { pairing, subscription } = this.state;
    if (holds(subscription)) {
      if (subscription.url !== url) throw new RpcError(-32000, "pairing_already_used");
      return subscription;
    }
    if (holds(pairing) && pairing.expiresAt > this.now()) return pairing;
    throw new RpcError(-32000, "pairing_expired_or_mismatched");
  }

  async #subscribe(params) {
    const { url, secret, mode } = params.delivery ?? {};
    const ttl = params.ttlMs === undefined ? MAX_TTL : params.ttlMs; // null asks for a subscription without an end
    if (params.name !== EVENT.name || mode !== "webhook" || typeof url !== "string" || typeof secret !== "string") throw new RpcError(-32602, "invalid_parameters");
    if (ttl !== null && (!Number.isSafeInteger(ttl) || ttl <= 0)) throw new RpcError(-32602, "invalid_ttl");
    const { attemptId, code } = this.#pairing(params.arguments, url);
    const id = `dot_${crypto.createHash("sha256").update(`${attemptId}\n${url}`).digest("hex")}`;
    try {
      assertCallbackUrl(url);
      await verifyCallback({ id, url, secret }, this.send);
    } catch (error) {
      throw new RpcError(-32015, /^[a-z_]+$/.test(error.message) ? error.message : "callback_unreachable");
    }
    this.#pairing(params.arguments, url); // it may have been replaced while the callback was being checked
    const old = this.state.subscription?.attemptId === attemptId ? this.state.subscription : null;
    const rotated = old && old.secret !== secret;
    const expiresAt = ttl === null ? null : this.now() + Math.min(ttl, MAX_TTL);
    if (this.state.pairing?.attemptId === attemptId) this.state.pairing = null;
    this.#connect({
      attemptId, code, id, url, secret, expiresAt,
      previousSecret: rotated ? old.secret : (old?.previousSecret ?? null),
      rotationUntil: rotated ? this.now() + 5 * 60_000 : (old?.rotationUntil ?? 0),
      sessions: old?.sessions ?? [],
    });
    return { id, refreshBefore: expiresAt === null ? null : new Date(expiresAt).toISOString(), cursor: null, truncated: false };
  }

  /** ChatGPT may repeat this, so stopping a subscription that is already gone is fine. */
  #unsubscribe({ arguments: args, delivery }) {
    const sub = this.state.subscription;
    if (sub?.attemptId === args?.attempt_id && sameSecret(sub?.code, args?.pairing_code) && sub.url === delivery?.url) this.#connect(null);
    return {};
  }

  async #dispatch(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
          capabilities: { tools: {}, events: {} },
          serverInfo: SERVER_INFO,
        };
      case "server/discover":
        return { supportedVersions: [MODERN], capabilities: { tools: {}, events: {} } };
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOLS };
      case "events/list":
        return { events: [EVENT] };
      case "events/subscribe":
        return this.#subscribe(params);
      case "events/unsubscribe":
        return this.#unsubscribe(params);
      case "tools/call": {
        const result = await this.#call(params.name, params.arguments);
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: result.delivered === false };
      }
      default:
        throw new RpcError(-32601, "method_not_found");
    }
  }

  /** One MCP request in, `{ status, body }` out. The caller has already checked the token. */
  async rpc(message, headers = {}) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } } };
    }
    const { id, method } = message;
    if (id === undefined) return { status: 202, body: null };
    const params = message.params ?? {};
    const modern =
      method === "server/discover" ||
      headers["mcp-protocol-version"] === MODERN ||
      params._meta?.["io.modelcontextprotocol/protocolVersion"] === MODERN;
    try {
      const value = await this.#dispatch(method, params);
      const result = modern ? { resultType: "complete", ...value, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } } : value;
      return { status: 200, body: { jsonrpc: "2.0", id, result } };
    } catch (error) {
      const known = error instanceof RpcError;
      if (!known) console.error(error);
      const reason = known ? error.message : "internal_error";
      return { status: 200, body: { jsonrpc: "2.0", id, error: { code: known ? error.code : -32603, message: reason, data: { reason } } } };
    }
  }
}
