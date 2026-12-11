import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const profilePreference = ['acp', 'desktop', 'web', 'headless', 'sdk'];
const maxModels = 512;

const unquote = (value) => {
  const text = value.trim();
  return (text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))
    ? text.slice(1, -1)
    : text;
};

function keyValue(line) {
  const at = line.indexOf(':');
  return at < 0 ? undefined : { key: unquote(line.slice(0, at)), value: unquote(line.slice(at + 1)) };
}

const indentOf = (line) => line.length - line.trimStart().length;

/** Read the `llm-pi-ai.providers` table from the DSH settings YAML this profile boots with. */
export function parseDshProviders(text) {
  const providers = new Map();
  let section = false;
  let inProviders = false;
  let provider;
  let model;
  let modelIndent = -1;
  let inEfforts = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = indentOf(raw);
    const line = raw.trim();
    if (indent === 0) {
      section = line.startsWith('llm-pi-ai:');
      inProviders = false;
      provider = undefined;
      model = undefined;
      continue;
    }
    if (!section) continue;
    if (!inProviders) {
      if (line === 'providers:') inProviders = true;
      continue;
    }
    if (!provider || indent <= indentOf('    ')) {
      if (!line.endsWith(':') || line.startsWith('-')) continue;
      provider = { id: line.slice(0, -1), displayName: undefined, models: [] };
      provider.indent = indent;
      providers.set(provider.id, provider);
      model = undefined;
      modelIndent = -1;
      continue;
    }
    if (indent === provider.indent + 2) {
      const entry = keyValue(line);
      if (entry?.key === 'displayName') provider.displayName = entry.value;
      continue;
    }
    if (indent === provider.indent + 4 && line.startsWith('- ')) {
      const entry = keyValue(line.slice(2));
      model = { id: entry?.key === 'id' ? entry.value : undefined, name: undefined, efforts: [] };
      provider.models.push(model);
      modelIndent = indent;
      inEfforts = false;
      continue;
    }
    if (!model) continue;
    const entry = keyValue(line);
    if (!entry) continue;
    if (indent === modelIndent + 2) {
      if (entry.key === 'name') model.name = entry.value;
      inEfforts = entry.key === 'reasoningEfforts';
    } else if (inEfforts && indent > modelIndent + 2 && entry.value) {
      model.efforts.push({ value: entry.key, label: entry.value });
    }
  }
  return [...providers.values()]
    .filter(({ models }) => models.length)
    .map(({ id, displayName, models }) => ({ id, name: displayName || id, models: models.filter(({ id }) => id) }));
}

/** Read the composed `agent-default-model` entry from one profile patch. */
export function parseDshDefaultSelection(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*-\s*id:\s*agent-default-model\b/.test(line));
  if (start < 0) return undefined;
  const baseIndent = indentOf(lines[start]);
  let inConfig = false;
  const selected = {};
  for (const raw of lines.slice(start + 1)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = indentOf(raw);
    if (indent <= baseIndent) break;
    const line = raw.trim();
    if (line === 'config:') {
      inConfig = true;
      continue;
    }
    if (!inConfig) continue;
    const entry = keyValue(line);
    if (entry && ['provider', 'model', 'reasoningEffort'].includes(entry.key)) selected[entry.key] = entry.value;
  }
  return selected.provider && selected.model
    ? { provider: selected.provider, model: selected.model, effort: selected.reasoningEffort }
    : undefined;
}

async function readDefaultSelection(home) {
  for (const profile of profilePreference) {
    const text = await readFile(join(home, 'profiles', profile, 'cordis.patch.yml'), 'utf8').catch(() => undefined);
    const selected = text && parseDshDefaultSelection(text);
    if (selected) return selected;
  }
  return undefined;
}

export async function readDshCatalog({ home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh') } = {}) {
  const settings = await readFile(join(home, 'settings.yaml'), 'utf8').catch(() => undefined);
  const providers = settings ? parseDshProviders(settings) : [];
  const models = providers.flatMap((provider) => provider.models.map((model) => ({
    value: JSON.stringify([provider.id, model.id]),
    label: [model.name || model.id, provider.name].filter(Boolean).join(' · '),
    ...(model.efforts.length && { efforts: model.efforts }),
  }))).slice(0, maxModels);
  const selectedRoute = models.length ? await readDefaultSelection(home) : undefined;
  const selected = selectedRoute && models.find(({ value }) => value === JSON.stringify([selectedRoute.provider, selectedRoute.model]));
  return {
    status: models.length ? 'configured' : 'unavailable',
    models,
    ...(selected && {
      defaultModel: selected.value,
      defaultModelLabel: selected.label,
      defaultModelStatus: 'reported',
      defaultModelSource: 'tool_config',
    }),
    ...(selectedRoute?.effort && {
      defaultEffort: selectedRoute.effort,
      defaultEffortLabel: selectedRoute.effort,
      defaultEffortSource: 'tool_config',
      ...(selected?.efforts && { effortOptions: selected.efforts }),
    }),
    ...(!models.length ? { message: 'dsh_setup_credential_missing' } : {}),
  };
}
