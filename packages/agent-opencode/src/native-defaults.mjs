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

function stateCandidates(environment = process.env) {
  // Resolve the home-derived locations only from the caller's own environment (or the real
  // process env during discovery) so tests never read the developer's real OpenCode state.
  const home =
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (environment === process.env ? homedir() : '');
  const directories = [
    environment.OPENCODE_STATE_DIR?.trim(),
    environment.XDG_STATE_HOME?.trim() && join(environment.XDG_STATE_HOME.trim(), 'opencode'),
    home && join(home, '.local', 'state', 'opencode'),
    environment.LOCALAPPDATA?.trim() && join(environment.LOCALAPPDATA.trim(), 'opencode'),
    environment.APPDATA?.trim() && join(environment.APPDATA.trim(), 'opencode'),
    environment.XDG_DATA_HOME?.trim() && join(environment.XDG_DATA_HOME.trim(), 'opencode'),
    home && join(home, '.local', 'share', 'opencode'),
  ].filter(Boolean);
  return [...new Set(directories)].flatMap((directory) => ['model.json', 'state.json'].map((name) => join(directory, name)));
}

/** OpenCode's recent/default model state, read without credentials. */
function stateModel(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const provider = typeof value.providerID === 'string' ? value.providerID.trim() : '';
  const model = typeof value.modelID === 'string' ? value.modelID.trim() : '';
  return provider && model ? provider + '/' + model : '';
}

function readStateDefaultModel(environment) {
  for (const path of stateCandidates(environment)) {
    try {
      const state = JSON.parse(readFileSync(path, 'utf8'));
      if (!state || typeof state !== 'object' || Array.isArray(state)) continue;
      const candidate = [state.model, state.recentModel, state.defaultModel, state.selectedModel]
        .map(stateModel)
        .find((value) => openCodeModelIdPattern.test(value));
      if (candidate) return candidate;
    } catch {
      // A missing or malformed local state file is not affirmative evidence.
    }
  }
  return '';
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
  if (!defaults.model) {
    const stateModel = readStateDefaultModel(environment);
    if (openCodeModelIdPattern.test(stateModel)) defaults.model = stateModel;
  }
  return defaults;
}
