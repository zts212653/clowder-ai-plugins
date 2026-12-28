// Loaded into the daemon with --import: callbacks to chatgpt.test are answered here instead of on the network.
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { Readable } from "node:stream";

export const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const { CLOWDER_DOT_HOME, CLOWDER_DOT_MCP_PORT } = process.env;
const file = (name) => path.join(CLOWDER_DOT_HOME, name);

/** fake.json changes how it behaves: `ackMs` accepts events slowly, `reads: false` never reads them. */
function behaviour() {
  try {
    return JSON.parse(fs.readFileSync(file("fake.json"), "utf8"));
  } catch {
    return {};
  }
}

async function tool(name, args) {
  const { token } = JSON.parse(fs.readFileSync(file("state.json"), "utf8"));
  const response = await fetch(`http://127.0.0.1:${CLOWDER_DOT_MCP_PORT}/mcp?token=${token}`, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return (await response.json()).result?.structuredContent;
}

async function onEvent({ data: { event_id } }) {
  const { source } = await tool("dot_read_source", { event_id });
  if (source.includes("SILENT")) return;
  await tool("dot_reply", { event_id, content: `收到：${source}` });
}

if (CLOWDER_DOT_MCP_PORT) {
  https.request = (url, options, onResponse) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = (body) => {
      const { headers } = options;
      const expected = crypto.createHmac("sha256", Buffer.alloc(32, 7)).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
      const valid = url.host === "chatgpt.test" && headers["webhook-signature"].includes(expected);
      const event = JSON.parse(body);
      const { ackMs = 0, reads = true } = event.name ? behaviour() : {};
      const response = Readable.from([event.type === "verification" ? JSON.stringify({ challenge: event.challenge }) : "{}"]);
      response.statusCode = valid ? 200 : 401;
      setTimeout(() => onResponse(response), ackMs);
      if (!valid || !event.name) return;
      fs.appendFileSync(file("events.log"), `${event.eventId}\n`);
      if (reads) setTimeout(() => onEvent(event).catch(console.error), 20);
    };
    return request;
  };
}
