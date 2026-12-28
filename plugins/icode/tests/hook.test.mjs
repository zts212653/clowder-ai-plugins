import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseModelsJSON } from "../hook.mjs";

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hook.mjs");

function runHook(req) {
  const res = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(req),
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.ok, true, `hook error: ${parsed.error}`);
  return parsed.result;
}

function writeProfile(modelsDir, id, lines) {
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.writeFileSync(path.join(modelsDir, `${id}.yaml`), lines.join("\n") + "\n", "utf8");
}

test("icode hook exposes resolvedModel from local YAML profiles and formats friendly account aliases", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "icode-hook-test-"));
  const modelsDir = path.join(tmp, "models");
  try {
    writeProfile(modelsDir, "022bad336fbd", [
      "id: 022bad336fbd",
      'name: "QWEN4"',
      "provider: openai",
      "model_id: qwen-max-latest",
      'api_key: "sk-1"',
    ]);
    writeProfile(modelsDir, "108abce8b407", [
      "id: 108abce8b407",
      'name: "dpsk1214 east"',
      "provider: openai",
      "model_id: deepseek-v4-flash-east",
      'api_key: "sk-2"',
    ]);
    writeProfile(modelsDir, "eedeb536a90b", [
      "id: eedeb536a90b",
      "provider: openai",
      "model_id: deepseek-v4-flash-west",
      'api_key: "sk-3"',
    ]);

    const probed = runHook({ action: "probe_models", configDir: tmp });
    assert.equal(probed.options.length, 3);
    assert.deepEqual(probed.options[0], {
      id: "022bad336fbd",
      label: "QWEN4",
      group: "openai",
      description: "qwen-max-latest",
      resolvedModel: "qwen-max-latest",
    });
    assert.equal(probed.options[2].label, "eedeb536a90b");
    assert.equal(probed.options[2].resolvedModel, "deepseek-v4-flash-west");

    const auth = runHook({ action: "check_auth", configDir: tmp });
    assert.equal(auth.state, "logged_in");
    assert.equal(auth.account, "QWEN4, dpsk1214 east +1");

    const live = runHook({ action: "read_live", configDir: tmp });
    assert.equal(live.accounts.length, 1);
    assert.equal(live.accounts[0].alias, "QWEN4, dpsk1214 east +1");

    const parsed = runHook({
      action: "parse_account",
      payload: { raw: JSON.stringify(live.accounts[0].auth) },
    });
    assert.equal(parsed.alias, "QWEN4, dpsk1214 east +1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseModelsJSON preserves resolvedModel from CLI model --json output", () => {
  const parsed = parseModelsJSON(JSON.stringify({
    active: "022bad336fbd",
    models: [
      {
        id: "022bad336fbd",
        name: "QWEN4",
        provider: "openai",
        modelId: "qwen-max-latest",
        active: true,
      },
      {
        id: "eedeb536a90b",
        name: "dpsk1214",
        provider: "openai",
        model_id: "deepseek-v4-flash-west",
      },
    ],
  }));
  assert.equal(parsed.defaultModel, "022bad336fbd");
  assert.equal(parsed.defaultModelLabel, "QWEN4");
  assert.equal(parsed.options.length, 2);
  assert.equal(parsed.options[0].resolvedModel, "qwen-max-latest");
  assert.equal(parsed.options[0].description, "qwen-max-latest");
  assert.equal(parsed.options[1].resolvedModel, "deepseek-v4-flash-west");
});
