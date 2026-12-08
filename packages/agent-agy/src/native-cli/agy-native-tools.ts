import vocabularyJson from '../../assets/agy-native-tool-vocabulary.json' with { type: 'json' };

// One qualified AGY vocabulary shared with the pre-effect hook. Components are
// model-request tools; init also names inactive tools that cannot be components.
const vocabulary: Record<string, unknown> = vocabularyJson;
function names(key: string): readonly string[] {
  const value = vocabulary[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`Invalid qualified AGY tool vocabulary: ${key}`);
  }
  return value;
}
export const AGY_NATIVE_TOOLS = names('components');
export const AGY_NATIVE_READ_TOOLS = names('readOnlyComponents');

// CLI 1.5 rewrites these declared file capabilities before sending model
// schemas. Normalize only their identity, never the observed event or inputs.
const aliases = vocabulary.fileToolAliases;
if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) {
  throw new Error('Invalid qualified AGY file tool aliases');
}
const fileToolAliases = new Map<string, string>();
for (const [legacy, canonical] of Object.entries(aliases)) {
  if (typeof canonical !== 'string' || !canonical.trim()) {
    throw new Error('Invalid qualified AGY file tool alias');
  }
  fileToolAliases.set(legacy, canonical);
}

export function canonicalAgyNativeFileToolName(name: string): string {
  return fileToolAliases.get(name) ?? name;
}

/** Keep the first spelling; older CLIs still need legacy component names. */
export function deduplicateAgyNativeFileTools(tools: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  return tools.filter((tool) => {
    const capability = canonicalAgyNativeFileToolName(tool);
    if (seen.has(capability)) return false;
    seen.add(capability);
    return true;
  });
}
