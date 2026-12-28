import fs from "node:fs";

// Use the same server file as the CLI. Only the port matters, even if Clowder listens on all interfaces.
const SERVER = process.env.CLOWDER_DOT_SERVER || new URL("../../../server.json", import.meta.url);

export async function clowder(path, options) {
  const { addr } = JSON.parse(fs.readFileSync(SERVER, "utf8"));
  const port = addr.split(":").at(-1);
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw new Error("invalid Clowder port");
  const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    ...options, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  return { ...(await response.json().catch(() => ({}))), status: response.status };
}
