import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { after, test } from "node:test";

if (process.platform === "win32") process.exit(0);
const home = fs.mkdtempSync("/tmp/dot-questions-");
after(() => fs.rmSync(home, { recursive: true, force: true }));
process.env.CLOWDER_DOT_HOME = home;
process.env.CLOWDER_DOT_SERVER = home + "/server.json";
fs.writeFileSync(process.env.CLOWDER_DOT_SERVER, JSON.stringify({ addr: "127.0.0.1:39211" }));
const { DotService } = await import("../src/service.mjs");
const { loadState } = await import("../src/state.mjs");
const { setupPage } = await import("../src/setup-page.mjs");

const rpc = async (service, method, params = {}) => (await service.rpc({ jsonrpc: "2.0", method, params, id: 1 })).body;
const connection = randomUUID();
const question = "这个方案有哪些成本？";
const agent = (id, displayName, changes) => ({ id, displayName, name: id, available: true, adapter: "mock", ...changes });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only the public event and the directly triggered final responses belong to this exchange.
function desk(t) {
  const source = { id: "chatgpt-dot-ask", enabled: true, defaultMode: "wake", defaultTargets: ["a", "b", "off", "dot"] };
  const agents = [agent("a", "甲"), agent("b", "乙"), agent("c", "未授权"), agent("off", "离线", { runtimeUnavailable: true }), agent("dot", "云猫", { adapter: "chatgpt-dot" })];
  const posts = new Map();
  const messages = [];
  const settings = { pluginId: "chatgpt-dot", values: { allowAnyCat: false } };
  const api = { source, agents, posts, messages, settings, calls: 0, action: "woken", now: Date.now() };
  const say = (body, status = 200) => new Response(JSON.stringify(body), { status });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    api.calls++;
    assert.ok(url.startsWith("http://127.0.0.1:39211/api/v1/"));
    const path = new URL(url).pathname.slice(7);
    if (path === "/ingress/sources") return say({ sources: [source] });
    if (path === "/plugins/chatgpt-dot/settings") {
      if (api.settingsOffline) throw new Error("settings unavailable");
      return say(settings, api.settingsStatus);
    }
    if (path === "/agents") {
      await api.onAgents?.();
      return say({ agents });
    }
    if (path === "/local/events") {
      const id = init.headers["idempotency-key"];
      const event = JSON.parse(init.body);
      assert.equal(init.method, "POST");
      assert.ok(id);
      if (api.reject) return say({ error: "private exception" }, 400);
      if (posts.has(id)) return say({ ...posts.get(id).receipt, deduplicated: true, targets: undefined });
      const receipt = { topicId: "topic", messageId: "event-" + posts.size, targets: event.targets, accepted: true, action: api.action };
      posts.set(id, { event, receipt });
      messages.push({ id: receipt.messageId, channel: "public", senderType: "event", topicId: "topic",
        eventMeta: { sourceId: event.source, externalId: id, topicKey: event.topicKey } });
      await api.onPost?.();
      if (api.drop) throw new Error("lost receipt at /private/path");
      return say(receipt, 202);
    }
    if (path === "/topics/topic/messages") {
      assert.equal(new URL(url).searchParams.get("compact"), "1");
      await api.onRead?.();
      return api.deleted ? say({}, 404) : say({ messages });
    }
    throw new Error("unexpected host request");
  });
  const options = { now: () => api.now, send: async () => ({ status: 200 }) };
  const subscription = { id: "s", attemptId: connection, secret: "whsec_" + Buffer.alloc(32).toString("base64"), sessions: [], expiresAt: null };
  const restart = (state = loadState()) => (api.service = new DotService(state, options));
  restart({ ...loadState(), subscription, questions: [] });
  const tool = async (name, args) => {
    const { error, result } = await rpc(api.service, "tools/call", { name, arguments: { connection, ...args } });
    assert.equal(error, undefined, name + " should return a tool result");
    assert.equal(result.isError, result.structuredContent.delivered === false);
    return result.structuredContent;
  };
  const ask = (args) => tool("dot_ask", { question, targets: ["甲"], ...args });
  const answers = (question_id, args) => tool("dot_get_answers", { question_id, wait_seconds: 0, ...args });
  const answer = (agentId, content, changes) => messages.push({
    id: "reply-" + messages.length, topicId: "topic", channel: "public", senderType: "agent", status: "complete",
    agentId, content, triggerMessageId: "event-0", thinking: "private thinking", toolEvents: [{ output: "private tools" }], ...changes,
  });
  return Object.assign(api, { ask, answers, answer, restart, list: (args) => tool("dot_ask", args) });
}

test("both tools are discoverable, with a way to give a new chat just the current connection", async (t) => {
  const { service } = desk(t);
  const { tools } = (await rpc(service, "tools/list")).result;
  const ask = tools.find((item) => item.name === "dot_ask");
  const read = tools.find((item) => item.name === "dot_get_answers");
  assert.ok(ask && read);
  assert.equal(ask.annotations.readOnlyHint, false);
  assert.equal(ask.annotations.openWorldHint, true);
  assert.equal(read.annotations.readOnlyHint, true);
  assert.ok(!JSON.stringify(tools).includes(connection));
  const page = setupPage(service.state);
  assert.ok(page.includes("chatgpt-dot-ask") && page.includes(connection));
  assert.doesNotMatch(page, /whsec_/);
});

test("a URL alone gives neither the names nor the ability to ask, even with the article ingress open", async (t) => {
  const d = desk(t);
  for (const bad of ["", undefined, "old", { id: connection }]) {
    assert.equal((await d.list({ connection: bad })).delivered, false);
    assert.equal((await d.ask({ connection: bad })).delivered, false);
  }
  d.service.state.subscription.expiresAt = d.now;
  assert.equal((await d.ask()).delivered, false);
  assert.equal(d.calls, 0);
  d.service.state.subscription.expiresAt = null;
  const open = { ...d.source };
  for (const closed of [{ enabled: false }, { id: "chatgpt-dot" }, { defaultMode: "notify" }, { defaultMode: "record" },
    { defaultMode: "future" }, { defaultTargets: [] }, { defaultTargets: ["off", "dot"] }]) {
    Object.assign(d.source, open, closed);
    assert.equal((await d.ask()).delivered, false);
  }
  assert.equal(d.posts.size, 0);
});

test("only the chosen cats, by name or ID, can be addressed. No fallback or caller-chosen routing", async (t) => {
  const d = desk(t);
  const roster = await d.list();
  assert.deepEqual(roster.cats, ["甲", "乙"]);
  assert.doesNotMatch(JSON.stringify(roster), /未授权|云猫|离线/);
  for (const targets of [[], ["@all"], ["甲", "c"], ["云猫"], ["off"], ["甲", "甲"], ["b", "乙"], [true], null, "b"]) {
    assert.equal((await d.ask({ targets })).delivered, false, JSON.stringify(targets));
  }
  for (const bad of [{ topicId: "other" }, { source: "me" }, { follow_up_to: "other" }, { question: " " },
    { question: "x".repeat(4001) }, { question: null }, { targets: undefined }]) assert.equal((await d.ask(bad)).delivered, false);
  assert.equal(d.posts.size, 0);
  const sent = await d.ask({ targets: ["@甲", "b"], question: "问题里提到 @all 和 @云猫" });
  assert.equal(sent.delivered, true);
  assert.ok(sent.question_id && sent.topic);
  assert.match(sent.topic, /甲.*乙/);
  const [{ event }] = d.posts.values();
  assert.deepEqual(event.targets, ["a", "b"]);
  assert.equal(event.source, "chatgpt-dot-ask");
  assert.ok(event.topicKey && !event.topicId && !event.projectId);
  assert.match(event.body, /外部|来自 ChatGPT/);
  assert.match(event.body, /授权/);
  assert.doesNotMatch(JSON.stringify(event), new RegExp(connection));
});

test("the optional all-members setting follows new arrivals without broadcasting or including Dot", async (t) => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../clowder-plugin.json", import.meta.url), "utf8"));
  const field = manifest.settings?.find((f) => f.key === "allowAnyCat");
  assert.equal(field?.type, "boolean");
  assert.equal(field.default, false);
  const d = desk(t);
  d.source.defaultTargets = ["a"];
  d.agents[2].displayName = "丙";
  assert.deepEqual((await d.list()).cats, ["甲"]);
  d.settings.values.allowAnyCat = true;
  assert.deepEqual((await d.list()).cats, ["甲", "乙", "丙"]);
  d.agents.push(agent("new", "新猫"), agent("disabled", "停用", { available: false }), agent("otherdot", "另一只", { adapter: "chatgpt-dot" }));
  assert.deepEqual((await d.list()).cats, ["甲", "乙", "丙", "新猫"]);
  for (const target of ["@all", "停用", "离线", "云猫", "另一只"]) {
    assert.equal((await d.ask({ targets: [target] })).delivered, false);
  }
  assert.equal(d.posts.size, 0);
  const result = await d.ask({ targets: ["新猫"], question: "你怎么看？" });
  assert.ok(result.delivered);
  assert.deepEqual([...d.posts.values()][0].event.targets, ["new"]);
  d.answer("new", "新成员的回答");
  assert.deepEqual((await d.answers(result.question_id)).answers, [{ cat: "新猫", text: "新成员的回答" }]);
  d.agents.splice(d.agents.findIndex((a) => a.id === "new"), 1);
  assert.equal((await d.ask({ targets: ["新猫"] })).delivered, false);
  assert.equal((await d.answers(result.question_id)).delivered, false);
  assert.equal(d.posts.size, 1);
});

test("only an explicit host opt-in can expand the original list, and revocation takes effect on pending reads", async (t) => {
  const d = desk(t);
  d.settings.values.allowAnyCat = true;
  const sent = await d.ask({ targets: ["c"] });
  assert.ok(sent.delivered);
  d.answer("c", "这条不应传回");
  d.onRead = () => { d.settings.values.allowAnyCat = false; };
  const closed = await d.answers(sent.question_id);
  assert.equal(closed.delivered, false);
  assert.doesNotMatch(JSON.stringify(closed), /不应传回/);
  assert.equal((await d.ask({ targets: ["c"], allowAnyCat: true })).delivered, false);
  for (const flag of [false, null, "true", 1, undefined]) {
    d.settings.values.allowAnyCat = flag;
    assert.deepEqual((await d.list()).cats, ["甲", "乙"]);
  }
  d.settings.values.allowAnyCat = true;
  d.settings.pluginId = "other-plugin";
  assert.deepEqual((await d.list()).cats, ["甲", "乙"]);
  d.settings.pluginId = "chatgpt-dot";
  d.settingsStatus = 500;
  assert.deepEqual((await d.list()).cats, ["甲", "乙"]);
  d.settingsOffline = true;
  assert.deepEqual((await d.list()).cats, ["甲", "乙"]);
});

test("any-member mode still needs the enabled question ingress in wake mode and explicit targets", async (t) => {
  const d = desk(t);
  d.settings.values.allowAnyCat = true;
  const open = { ...d.source, defaultTargets: undefined };
  for (const closed of [{ enabled: false }, { id: "chatgpt-dot" }, { defaultMode: "record" }, { defaultMode: "notify" }, { defaultMode: "future" }]) {
    Object.assign(d.source, open, closed);
    assert.equal((await d.ask()).delivered, false);
  }
  Object.assign(d.source, open);
  assert.equal((await d.ask({ targets: [] })).delivered, false);
  assert.equal((await d.ask({ targets: undefined })).delivered, false);
  assert.equal(d.posts.size, 0);
  assert.equal((await d.ask({ targets: ["乙"] })).delivered, true);
  assert.deepEqual([...d.posts.values()][0].event.targets, ["b"]);
  d.settings.values.allowAnyCat = false;
  assert.equal((await d.ask()).delivered, false);
});

test("the permission check runs at dispatch and at the point of returning answers", async (t) => {
  const d = desk(t);
  d.onAgents = () => { d.source.enabled = false; };
  assert.equal((await d.ask()).delivered, false);
  assert.equal(d.posts.size, 0);
  d.onAgents = undefined;
  d.source.enabled = true;
  const sent = await d.ask();
  d.answer("a", "private answer");
  d.onRead = () => { d.source.enabled = false; };
  const revoked = await d.answers(sent.question_id);
  assert.equal(revoked.delivered, false);
  assert.doesNotMatch(JSON.stringify(revoked), /private answer/);
});

test("a cat going offline does not hide the other cat's answer, or its own completed one", async (t) => {
  const d = desk(t);
  const sent = await d.ask({ targets: ["a", "b"] });
  d.answer("a", "好的");
  d.agents[0].runtimeUnavailable = d.agents[1].runtimeUnavailable = true;
  const result = await d.answers(sent.question_id);
  assert.deepEqual(result.answers, [{ cat: "甲", text: "好的" }]);
  assert.deepEqual(result.pending, []);
  assert.equal(result.failed[0].cat, "乙");
  assert.equal((await d.ask()).delivered, false);
});

test("a question must never put setup credentials into the shared topic or return them in answers", async (t) => {
  const d = desk(t);
  for (const value of [connection, d.service.state.token, d.service.state.subscription.secret]) {
    assert.equal((await d.ask({ question: "凭据 " + value })).delivered, false);
  }
  assert.equal(d.posts.size, 0);
  const sent = await d.ask();
  d.answer("a", "请看 " + d.service.state.token);
  const result = await d.answers(sent.question_id);
  assert.equal(result.failed.length, 1);
  assert.ok(!JSON.stringify(result).includes(d.service.state.token));
});

test("invalid or deleted sources and follow-ups cannot create a replacement topic", async (t) => {
  const d = desk(t);
  const sent = await d.ask();
  d.answer("a", "private");
  d.messages[0].eventMeta.externalId = "unrelated";
  assert.equal((await d.answers(sent.question_id)).delivered, false);
  d.deleted = true;
  assert.equal((await d.ask({ question: "再问一次", follow_up_to: sent.question_id })).delivered, false);
  assert.equal(d.posts.size, 1);
});

test("a polling call stays read-only and returns the answer as soon as it becomes available", async (t) => {
  const d = desk(t);
  const sent = await d.ask();
  const first = d.answers(sent.question_id, { wait_seconds: 1 });
  await delay(20);
  d.answer("a", "收到");
  assert.deepEqual((await first).answers, [{ cat: "甲", text: "收到" }]);
  assert.equal((await d.answers(sent.question_id, { wait_seconds: 100 })).delivered, false);
  assert.equal(d.posts.size, 1);
});

test("answers follow their exact question across a restart and exclude other conversations, steps and partial replies", async (t) => {
  const d = desk(t);
  const sent = await d.ask({ targets: ["a", "b"] });
  d.answer("a", "private dm", { channel: "dm" });
  d.answer("a", "private topic", { topicId: "another" });
  d.answer("a", "private turn", { triggerMessageId: "other" });
  d.answer("a", "private user", { senderType: "user" });
  d.answer("c", "private third");
  d.answer("a", "private recipient", { recipientAgentId: "b" });
  const before = await d.answers(sent.question_id);
  assert.deepEqual(before.answers, []);
  assert.deepEqual(before.pending, ["甲", "乙"]);
  assert.doesNotMatch(JSON.stringify(before), /private/);
  d.answer("b", "private draft", { status: "streaming" });
  d.answer("a", "先看时间成本");
  d.restart();
  const first = await d.answers(sent.question_id);
  assert.deepEqual(first.answers, [{ cat: "甲", text: "先看时间成本" }]);
  assert.deepEqual(first.pending, ["乙"]);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  d.answer("b", "再看现金成本");
  const done = await d.answers(sent.question_id);
  assert.deepEqual(done.pending, []);
  assert.equal(done.answers[1].text, "再看现金成本");
  assert.doesNotMatch(JSON.stringify(loadState()), /这个方案|先看时间|现金成本/);
  const follow = await d.ask({ question: "怎么估时间？", follow_up_to: sent.question_id });
  assert.notEqual(follow.question_id, sent.question_id);
  const [one, two] = d.posts.values();
  assert.equal(one.event.topicKey, two.event.topicKey);
  assert.deepEqual((await d.answers(follow.question_id)).answers, []);
  assert.equal(d.posts.size, 2);
});

test("a retry cannot call twice, even after a lost acknowledgment, a refusal and a restart", async (t) => {
  const d = desk(t);
  d.drop = true;
  d.onPost = () => delay(10);
  const results = await Promise.all([d.ask(), d.ask()]);
  assert.ok(results.some((x) => !x.delivered));
  assert.doesNotMatch(JSON.stringify(results), /private/);
  d.drop = false;
  d.reject = true;
  await d.ask();
  d.reject = false;
  d.restart();
  const sent = await d.ask();
  assert.ok(sent.delivered && sent.question_id);
  d.now += 9 * 60_000;
  assert.equal((await d.ask()).question_id, sent.question_id);
  d.now += 9 * 60_000;
  assert.equal((await d.ask()).question_id, sent.question_id);
  assert.equal(d.posts.size, 1);
  assert.equal(loadState().questions.length, 1);
});

test("wakes are counted per cat across simultaneous questions, restart and failed attempts", async (t) => {
  const d = desk(t);
  d.reject = true;
  await d.ask({ targets: ["a", "b"] });
  d.reject = false;
  const replies = await Promise.all(Array.from({ length: 7 }, (_, i) => d.ask({ targets: ["a", "b"], question: String(i) })));
  assert.equal(replies.filter((item) => item.delivered).length, 4);
  d.restart();
  assert.match((await d.ask({ question: "next" })).reason, /limit/);
  assert.equal(d.posts.size, 4);
  d.now += 86_400_001;
  assert.equal((await d.answers(replies.find((r) => r.delivered).question_id)).delivered, false);
  assert.ok((await d.ask({ question: "next" })).delivered);
});

test("without a durable reservation nothing goes out", async (t) => {
  const d = desk(t);
  t.mock.method(fs, "writeFileSync", () => { throw new Error("private disk path"); });
  const failed = await d.ask();
  assert.equal(failed.delivered, false);
  assert.doesNotMatch(failed.reason, /private/);
  assert.equal(d.posts.size, 0);
});

test("a disk failure after the host accepts the question is recoverable without a second wake", async (t) => {
  const d = desk(t);
  const write = fs.writeFileSync;
  let writes = 0;
  t.mock.method(fs, "writeFileSync", (...args) => {
    if (++writes === 2) throw new Error("no space");
    return write(...args);
  });
  assert.equal((await d.ask()).delivered, false);
  d.restart();
  const retry = await d.ask();
  assert.ok(retry.delivered && retry.question_id);
  d.answer("a", "只有一次");
  assert.deepEqual((await d.answers(retry.question_id)).answers, [{ cat: "甲", text: "只有一次" }]);
  assert.equal(d.posts.size, 1);
});

test("long answers are marked and never cut a Unicode character in half", async (t) => {
  const d = desk(t);
  const sent = await d.ask();
  d.answer("a", "好" + "😺".repeat(13000));
  const { answers } = await d.answers(sent.question_id);
  assert.equal(answers[0].truncated, true);
  assert.equal([...answers[0].text].length, 12000);
  assert.ok(answers[0].text.endsWith("😺"));
});

test("a renewal keeps a question, a new pairing cannot retrieve or follow up on it", async (t) => {
  const d = desk(t);
  const sent = await d.ask();
  d.answer("a", "原对话");
  d.service.state.subscription = { ...d.service.state.subscription, expiresAt: d.now + 600000 };
  assert.equal((await d.answers(sent.question_id)).answers[0].text, "原对话");
  const other = randomUUID();
  d.service.state.subscription = { ...d.service.state.subscription, id: "new", attemptId: other };
  assert.equal((await d.answers(sent.question_id)).delivered, false);
  assert.equal((await d.answers(sent.question_id, { connection: other })).delivered, false);
  assert.equal((await d.ask({ connection: other, follow_up_to: sent.question_id })).delivered, false);
  assert.equal(d.posts.size, 1);
});

test("a disabled ingress, a changed connection and a cancelled event also close access during a read", async (t) => {
  const d = desk(t);
  const { question_id } = await d.ask();
  d.answer("a", "private");
  d.source.enabled = false;
  assert.equal((await d.answers(question_id)).delivered, false);
  d.source.enabled = true;
  d.source.defaultTargets = ["b"];
  assert.equal((await d.answers(question_id)).delivered, false);
  d.source.defaultTargets = ["a", "b"];
  assert.equal((await d.answers("not-a-question")).delivered, false);
  const id = d.service.summon({ prompt: "问问甲", session: "turn" }, () => {});
  assert.equal((await d.ask({ connection: id })).delivered, false);
  await rpc(d.service, "tools/call", { name: "dot_read_source", arguments: { event_id: id } });
  const other = await d.ask({ connection: id });
  assert.equal(other.delivered, true);
  assert.equal((await d.answers(other.question_id)).delivered, false);
  d.service.close(id);
  assert.equal((await d.answers(other.question_id, { connection: id })).delivered, false);
  d.onRead = () => { d.service.state.subscription = null; };
  const result = await d.answers(question_id);
  assert.equal(result.delivered, false);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("a rate limit, an interrupted answer and a deleted topic never look like a successful answer", async (t) => {
  const d = desk(t);
  d.action = "rate_limited";
  const limited = await d.ask();
  assert.equal(limited.delivered, false);
  assert.match(limited.reason, /limit/);
  d.action = "woken";
  const { question_id } = await d.ask({ question: "新问题" });
  d.answer("a", "private failure", { status: "interrupted", triggerMessageId: "event-1" });
  const result = await d.answers(question_id);
  assert.deepEqual(result.pending, []);
  assert.equal(result.failed.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  d.deleted = true;
  assert.equal((await d.answers(question_id)).delivered, false);
  assert.equal(d.posts.size, 2);
});
