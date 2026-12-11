import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Remove JSONC comments and trailing commas without touching quoted strings. */
function stripJsonc(text) {
  let output = '';
  let quote;
  for (let index = 0; index < text.length; index += 1) {
    const current = text[index];
    const next = text[index + 1];
    if (quote !== undefined) {
      output += current;
      if (current === '\\') {
        index += 1;
        output += text[index] ?? '';
      } else if (current === quote) {
        quote = undefined;
      }
      continue;
    }
    if (current === '"' || current === "'") {
      quote = current;
      output += current;
      continue;
    }
    if (current === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      output += '\n';
      continue;
    }
    if (current === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 1;
      continue;
    }
    output += current;
  }
  return output.replace(/,\s*([}\]])/gu, '$1');
}

function configCandidates(environment = process.env) {
  if (environment.OPENCODE_CONFIG?.trim()) return [environment.OPENCODE_CONFIG.trim()];
  const directories = [
    environment.OPENCODE_CONFIG_DIR?.trim(),
    environment.XDG_CONFIG_HOME?.trim() && join(environment.XDG_CONFIG_HOME.trim(), 'opencode'),
    process.platform === 'win32' && environment.APPDATA?.trim() && join(environment.APPDATA.trim(), 'opencode'),
    join(homedir(), '.config', 'opencode'),
  ].filter(Boolean);
  return [...new Set(directories)].flatMap((directory) =>
    ['opencode.json', 'opencode.jsonc'].map((name) => join(directory, name)));
}

/** Read only the user's default model/effort; never expose credentials from the config. */
export function readOpenCodeDefaults(environment = process.env) {
  for (const path of configCandidates(environment)) {
    try {
      const config = JSON.parse(stripJsonc(readFileSync(path, 'utf8')));
      const model = typeof config?.model === 'string' && config.model.trim() ? config.model.trim() : undefined;
      const effort = [config?.reasoningEffort, config?.options?.reasoningEffort]
        .find((value) => typeof value === 'string' && value.trim());
      if (model || effort) return { model, effort: effort?.trim() };
    } catch {
      // A missing or malformed local config is not affirmative evidence.
    }
  }
  return {};
}
