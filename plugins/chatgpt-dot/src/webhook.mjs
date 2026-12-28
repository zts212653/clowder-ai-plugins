import crypto from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import net from "node:net";

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
]) blocked.addSubnet(address, prefix, "ipv4");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  blocked.addSubnet(address, prefix, "ipv6");
}

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export function assertCallbackUrl(raw) {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("callback_invalid");
  if (net.isIP(host) && !isPublicAddress(host)) throw new Error("callback_not_public");
  return url;
}

/** Runs at connect time, so the address that was checked is the address that is used. */
export function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, records) => {
    if (error) return callback(error);
    if (!records.length || !records.every((record) => isPublicAddress(record.address))) {
      return callback(new Error("callback_not_public"));
    }
    if (options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  });
}

function signingKey(value) {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(value)?.[1];
  const key = Buffer.from(encoded ?? "", "base64");
  if (key.length < 24 || key.length > 64) throw new Error("callback_secret_invalid");
  return key;
}

export function signedHeaders(id, sub, body, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  const sign = (value) =>
    `v1,${crypto.createHmac("sha256", signingKey(value)).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
  const signatures = [sign(sub.secret)];
  if (sub.previousSecret && sub.rotationUntil > now) signatures.push(sign(sub.previousSecret));
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
    "X-MCP-Subscription-Id": sub.id,
  };
}

/** Never follows redirects. */
export function sendWebhook(rawUrl, headers, body) {
  const url = assertCallbackUrl(rawUrl);
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      { method: "POST", lookup: publicLookup, headers: { ...headers, "content-length": Buffer.byteLength(body) }, signal: AbortSignal.timeout(15_000) },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
          if (text.length > 65_536) request.destroy(new Error("callback_response_too_large"));
        });
        response.on("end", () => resolve({ status: response.statusCode, body: text }));
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** Proves the callback belongs to whoever holds the signing secret before any event goes there. */
export async function verifyCallback(sub, send) {
  const challenge = crypto.randomUUID();
  const body = JSON.stringify({ type: "verification", challenge });
  const response = await send(sub.url, signedHeaders(`verification_${crypto.randomUUID()}`, sub, body), body);
  let echo;
  try {
    echo = JSON.parse(response.body).challenge;
  } catch {}
  if (response.status < 200 || response.status >= 300 || echo !== challenge) throw new Error("challenge_failed");
}
