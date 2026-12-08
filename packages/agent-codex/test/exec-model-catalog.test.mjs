import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  CODEX_CUSTOM_MODEL_CATALOG_ENTRIES,
  buildCodexModelCatalogFileContent,
  withoutUpdatePlanInstructions,
} from '../src/exec-model-catalog.mjs';

describe('codex custom-model catalog injection', () => {
  test('module catalog entries carry the CLI-required schema fields', () => {
    const requiredFields = [
      'slug',
      'display_name',
      'supported_reasoning_levels',
      'shell_type',
      'visibility',
      'supported_in_api',
      'priority',
      'support_verbosity',
      'truncation_policy',
      'supports_parallel_tool_calls',
      'experimental_supported_tools',
      'model_messages',
    ];
    for (const [slug, entry] of Object.entries(CODEX_CUSTOM_MODEL_CATALOG_ENTRIES)) {
      assert.equal(entry.slug, slug, 'entry slug must match its map key');
      for (const field of requiredFields) {
        assert.ok(field in entry, `entry ${slug} is missing ${field}`);
      }
    }
    const parsed = JSON.parse(buildCodexModelCatalogFileContent({ nativeContextWindowTokens: 1_000_000 }));
    assert.deepEqual(
      parsed.models.map((item) => item.slug).sort(),
      Object.keys(CODEX_CUSTOM_MODEL_CATALOG_ENTRIES).sort(),
    );
    for (const item of parsed.models) {
      assert.equal(item.context_window, 1_000_000, `entry ${item.slug} must carry the invocation native window`);
      assert.equal(item.max_context_window, 1_000_000, `entry ${item.slug} must carry the matching ceiling`);
    }
  });

  // Codex pins both windows to 272_000 for models missing from its own catalog
  // and then applies `min(--config model_context_window, max_context_window)`,
  // so a configured 1M window was silently clamped to 272_000 (258_400 usable).
  // The entry must therefore declare the native window, and it must reach the
  // serialized file — a value readable only from the typed constant would not
  // change what the CLI sees.
  // Regression for a P1 caught in review: the line array was joined with
  // "'\n'" (quote + newline + quote) instead of "\n", so every line boundary
  // carried a stray pair of quotes into the system prompt. The catalog file is
  // what the CLI actually reads, so assert on the serialized artifact.
  //
  // The 16,979-char adapted text is exactly what codex-cli 0.163.0 sends when
  // it renders fallback metadata with update_plan disabled (measured through a
  // loopback Responses fixture). If this changes, re-measure against the CLI;
  // do not merely update the number.
  test('default catalog instructions match the CLI fallback text with update_plan disabled', () => {
    const parsed = JSON.parse(buildCodexModelCatalogFileContent());
    for (const item of parsed.models) {
      const template = item.model_messages.instructions_template;
      assert.equal(typeof template, 'string', `entry ${item.slug} must carry a template`);
      assert.ok(!template.includes("'\n'"), 'template must not contain a quote-wrapped join separator');
      assert.ok(!/(?:^|\n)'|'(?:\n|$)/.test(template), 'no line may start or end with a stray quote');
      assert.equal(template.includes('update_plan'), false, 'disabled update_plan guidance must be removed');
      assert.equal(template.length, 16_979, 'instructions must match the CLI-adapted fallback text');
      assert.equal(
        createHash('sha256').update(template, 'utf8').digest('hex'),
        '3b08633fa672906666659d764864dfda1d7af5b5111ea5817c8f46e5de4e1a8d',
        'instructions must stay byte-identical to the CLI-adapted fallback text',
      );
    }
  });

  // The snapshot is a pinned upstream asset, not a hand-maintained paraphrase:
  // openai/codex rust-v0.163.0 codex-rs/models-manager/prompt.md with its single
  // trailing LF removed. If this hash changes, update the source pin and the
  // sync script output together.
  test('raw fallback snapshot matches the pinned upstream source hash when update_plan is enabled', () => {
    const parsed = JSON.parse(buildCodexModelCatalogFileContent({ updatePlanEnabled: true }));
    const template = parsed.models[0].model_messages.instructions_template;
    assert.ok(template.includes('update_plan'), 'enabled update_plan tools need the full template');
    assert.equal(template.length, 20_750, 'raw template must stay byte-identical to the upstream prompt.md');
    assert.equal(
      createHash('sha256').update(template, 'utf8').digest('hex'),
      'ebfcbdce4a6c353e85d6cde37e508b89c77a902bd27771c91caba5fd494bdb83',
      'fallback instructions must stay byte-identical to the pinned upstream prompt.md',
    );
  });

  // Ports the upstream `update_plan_instructions_tests.rs` fixtures so a future
  // edit cannot quietly remove unrelated planning guidance.
  test('update_plan filtering matches the CLI semantics', () => {
    assert.equal(
      withoutUpdatePlanInstructions(
        'Before.\n\n## Planning\nYou have access to an `update_plan` tool which tracks steps.\n\n### Examples\nKeep steps current.\n\n## Work\nImplement.\n\n## `update_plan`\nUpdate the checklist.\n\n# Next\n## Planning\nDiscuss architecture and inspect update_plan before editing.\n',
      ),
      'Before.\n\n## Work\nImplement.\n\n# Next\n## Planning\nDiscuss architecture and inspect update_plan before editing.\n',
    );
    assert.equal(
      withoutUpdatePlanInstructions(
        '# Plan Mode\nKeep planning.\n\n## Plan Mode vs update_plan tool\nThe tools are separate.\n\n## Execution\nDo not edit.\n\n## Plan tool\nWhen using the planning tool:\n- Update steps.\n',
      ),
      '# Plan Mode\nKeep planning.\n\n## Execution\nDo not edit.\n\n',
    );
    assert.equal(
      withoutUpdatePlanInstructions(
        'Keep working.\n- Use the plan tool to explain the work\n    - Skip simple tasks.\n    - Keep steps current.\n- Explain discoveries.\n- If you create a checklist or task list, update its statuses.\n\nProgress visibility:\nIf update_plan is available, use it for complex work.\n\nCompletion:\nVerify the result.\n',
      ),
      'Keep working.\n- Explain discoveries.\n\nCompletion:\nVerify the result.\n',
    );
  });

  test('the signed bundle contains the exact CLI catalog fixture', () => {
    assert.equal(
      readFileSync(new URL('../assets/exec-model-catalog.json', import.meta.url), 'utf8'),
      buildCodexModelCatalogFileContent(),
    );
  });
});
