import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const openCodeModelIdPattern = /^[a-z0-9._-]+\/[a-z0-9][a-z0-9._:/-]{0,254}$/i;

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
  const xdgConfig = environment.XDG_CONFIG_HOME?.trim();
  const directories = [
    environment.OPENCODE_CONFIG_DIR?.trim(),
    xdgConfig && join(xdgConfig, 'opencode'),
    !xdgConfig && process.platform === 'win32' && environment.APPDATA?.trim() && join(environment.APPDATA.trim(), 'opencode'),
    !xdgConfig && join(homedir(), '.config', 'opencode'),
  ].filter(Boolean);
  return [...new Set(directories)].flatMap((directory) =>
    ['opencode.jsonc', 'opencode.json'].map((name) => join(directory, name)));
}

/** Read only the user's default model/effort; never expose credentials from the config. */
export function readOpenCodeDefaults(environment = process.env) {
  const defaults = {};
  let foundModel = false;
  for (const path of configCandidates(environment)) {
    try {
      const config = JSON.parse(stripJsonc(readFileSync(path, 'utf8')));
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
      if (!foundModel && Object.hasOwn(config, 'model')) {
        foundModel = true;
        const model = typeof config.model === 'string' ? config.model.trim() : '';
        if (openCodeModelIdPattern.test(model)) defaults.model = model;
      }
      if (!defaults.effort) {
        const effort = [config.reasoningEffort, config.options?.reasoningEffort]
          .find((value) => typeof value === 'string' && value.trim());
        if (effort) defaults.effort = effort.trim();
      }
      if (foundModel && defaults.effort) break;
    } catch {
      // A missing or malformed local config is not affirmative evidence.
    }
  }
  return defaults;
}
