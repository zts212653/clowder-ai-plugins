import { CODEX_FALLBACK_MODEL_INSTRUCTIONS } from './exec-model-catalog-instructions.mjs';

// Only models missing from the CLI's built-in catalog belong here. The override replaces that entire catalog.
const DEEPSEEK_FLASH_REASONING_LEVELS = [
  { effort: 'low', description: 'Fast responses with lighter reasoning' },
  { effort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
  { effort: 'high', description: 'Greater reasoning depth for complex problems' },
  { effort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
  { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
];

/**
 * NEVER add a model that Codex ships in its own built-in catalog here: the flag
 * REPLACES that catalog wholesale, so registering a builtin slug would
 * silently drop every built-in entry for that invocation. Membership in this
 * map *is* the gate.
 */
export const CODEX_CUSTOM_MODEL_CATALOG_ENTRIES = {
  'deepseek-flash': {
    slug: 'deepseek-flash',
    display_name: 'DeepSeek Flash',
    supported_reasoning_levels: DEEPSEEK_FLASH_REASONING_LEVELS,
    shell_type: 'shell_command',
    visibility: 'hide',
    supported_in_api: true,
    priority: 23,
    support_verbosity: true,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    // Parity with the fallback metadata Codex used before this entry existed
    // (captured request body: parallel_tool_calls=false).
    supports_parallel_tool_calls: false,
    experimental_supported_tools: [],
    model_messages: { instructions_template: CODEX_FALLBACK_MODEL_INSTRUCTIONS },
  },
};

const UPDATE_PLAN_SECTION_HEADINGS = new Set([
  '## Planning',
  '## `update_plan`',
  '## Plan tool',
  '## Plan Mode vs update_plan tool',
]);

function findSectionEnd(lines, headerIndex) {
  for (let next = headerIndex + 1; next < lines.length; next++) {
    if (lines[next].startsWith('# ') || lines[next].startsWith('## ')) return next;
  }
  return lines.length;
}

function isChecklistSection(
  lines,
  headerIndex,
  sectionEnd,
  heading,
) {
  if (heading !== '## Planning') return true;
  return lines
    .slice(headerIndex, sectionEnd)
    .some(
      (candidate) =>
        candidate.startsWith('You have access to an `update_plan` tool') ||
        candidate.startsWith('When `update_plan` is available, follow this section'),
    );
}

function skipIndentedContinuation(lines, index) {
  let next = index;
  while (next < lines.length && (lines[next].startsWith(' ') || lines[next].startsWith('\t'))) {
    next += 1;
  }
  return next;
}

/**
 * Port of `codex-rs/prompts/src/update_plan_instructions.rs`. Codex applies
 * this filter to fallback instructions when `tools.update_plan` is disabled,
 * but deliberately skips it when a model catalog is present. We must apply the
 * same semantics ourselves before embedding the template in the catalog.
 */
export function withoutUpdatePlanInstructions(instructions) {
  const lines = instructions.split(/(?<=\n)/);
  const rendered = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index].trimEnd();
    if (UPDATE_PLAN_SECTION_HEADINGS.has(line)) {
      const end = findSectionEnd(lines, index);
      if (isChecklistSection(lines, index, end, line)) {
        index = end;
        continue;
      }
    }

    if (line === 'Progress visibility:' && lines[index + 1]?.startsWith('If update_plan is available')) {
      index += 2;
      if (lines[index]?.trim() === '') index += 1;
      continue;
    }

    if (line.startsWith('- Use the plan tool ') || line.startsWith('- If you create a checklist or task list,')) {
      index = skipIndentedContinuation(lines, index + 1);
      continue;
    }

    rendered.push(lines[index]);
    index += 1;
  }
  return rendered.join('');
}

/**
 * Serialized catalog file content for one invocation. The instructions
 * template is adapted to the invocation's actual tool set, and the window
 * fields are present only when this invocation owns a native window.
 */
export function buildCodexModelCatalogFileContent(options = {}) {
  const windowTokens = options.nativeContextWindowTokens;
  const hasNativeWindow = typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0;
  const instructions = options.updatePlanEnabled
    ? CODEX_FALLBACK_MODEL_INSTRUCTIONS
    : withoutUpdatePlanInstructions(CODEX_FALLBACK_MODEL_INSTRUCTIONS);
  const models = Object.values(CODEX_CUSTOM_MODEL_CATALOG_ENTRIES).map((entry) => ({
    ...entry,
    ...(hasNativeWindow ? { context_window: windowTokens, max_context_window: windowTokens } : {}),
    model_messages: { instructions_template: instructions },
  }));
  return `${JSON.stringify({ models }, null, 2)}\n`;
}
