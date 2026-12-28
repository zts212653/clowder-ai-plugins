import { fileURLToPath } from "node:url";
import { disable, enable, ensureDaemon } from "./src/client.mjs";
import { inUse } from "./src/state.mjs";

const actions = {
  resolve_launch: () => ({ binary: process.execPath, args: [fileURLToPath(new URL("./bin/dot-acp.mjs", import.meta.url))] }),
  probe_models: () => ({ options: [{ id: "dot", label: "ChatGPT Dot", isDefault: true }], defaultModel: "dot", defaultModelLabel: "ChatGPT Dot" }),
  /**
   * Clowder asks this at startup and on a manual rescan, and refuses to call a member that was logged out then.
   * The connection is made elsewhere, so it would not notice: say "unknown", and let @Dot itself explain how to connect.
   * It asks whether or not anyone uses the plugin. So this starts nothing before the first @Dot has, and the person went on from there.
   */
  async check_auth() {
    const { connected } = inUse() ? await ensureDaemon() : {};
    return connected ? { state: "logged_in", account: "ChatGPT" } : { state: "unknown" };
  },
  install: enable,
  enable,
  disable,
  uninstall: disable,
};

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { action } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Object.hasOwn(actions, action)) throw new Error(`unsupported action: ${action}`);
  console.log(JSON.stringify({ ok: true, result: (await actions[action]()) ?? {} }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message }));
}
