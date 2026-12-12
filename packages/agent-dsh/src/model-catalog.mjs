import { lstat, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { parse } from 'yaml';

const profilePreference = ['acp', 'desktop', 'web', 'headless', 'sdk'];
const maxModels = 512;
const name = (value) => typeof value === 'string' && value.trim() && !/^[{\[]/.test(value.trimStart()) ? value.trim() : undefined;

// Only project display data. Provider connections, credential references and unrelated patch entries stay local.
function readSource(text) {
  const doc = parse(text, { logLevel: 'silent' });
  const config = (id) => Array.isArray(doc)
    ? doc.findLast((item) => item?.id === id && !item.disabled)?.config
    : doc?.[id];
  const table = config('llm-pi-ai')?.providers;
  const providers = Object.entries(table ?? {}).flatMap(([id, provider]) => {
    if (!name(id) || !Array.isArray(provider?.models)) return [];
    const models = provider.models.flatMap((item) => {
      if (!name(item?.id)) return [];
      const efforts = Object.entries(item.reasoningEfforts ?? {})
        .filter(([value, label]) => name(value) && name(label))
        .map(([value, label]) => ({ value, label }));
      return [{ id: item.id, name: name(item.name), efforts }];
    });
    return models.length ? [{ id, name: name(provider.displayName) || id, models }] : [];
  });
  const route = [config('acp'), config('agent-default-model')].find((entry) => name(entry?.provider) && name(entry.model));
  if (route?.provider === 'deepseek-official' && config('llm-deepseek') && !providers.some(({ id }) => id === route.provider)) {
    providers.push({ id: route.provider, name: route.provider, models: [{ id: route.model, efforts: [] }] });
  }
  const selected = route && { provider: route.provider, model: route.model, effort: name(route.reasoningEffort) };
  return { providers, selected };
}

export const parseDshProviders = (text) => readSource(text).providers;
export const parseDshDefaultSelection = (text) => readSource(text).selected;

async function readLocal(home, file) {
  const [root, actual] = await Promise.all([realpath(home), realpath(file)]);
  if (relative(join(root, relative(home, file)), actual) || !(await lstat(file)).isFile()) return;
  return readSource(await readFile(file, 'utf8'));
}

export async function readDshCatalog({ home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), args = [] } = {}) {
  const unavailable = { status: 'unavailable', models: [], message: 'model_catalog_not_configured' };
  if (!home || !isAbsolute(home)) return unavailable;
  const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : undefined;
  if (args.includes('--profile') && (!profile || !/^[A-Za-z0-9_-]+$/.test(profile))) return unavailable;
  let source;
  if (args.includes('--patch')) {
    // The managed launch already selected this member's overlay. Never substitute another member's routes.
    const patch = args[args.indexOf('--patch') + 1];
    if (!patch || !isAbsolute(patch) || relative(home, dirname(patch)) || !/\.ya?ml$/i.test(patch)) return unavailable;
    source = await readLocal(home, patch).catch(() => undefined);
  } else {
    let selection;
    for (const id of profile ? [profile] : profilePreference) {
      const patch = await readLocal(home, join(home, 'profiles', id, 'cordis.patch.yml')).catch(() => undefined);
      selection ??= patch?.selected;
      if (patch?.providers.length) {
        source = patch;
        break;
      }
    }
    if (!source) {
      const settings = await readLocal(home, join(home, 'settings.yaml')).catch(() => undefined);
      if (settings) source = { ...settings, selected: selection ?? settings.selected };
    }
  }
  if (!source?.providers.length) return unavailable;
  const models = source.providers.flatMap((provider) => provider.models.map((model) => ({
    value: JSON.stringify([provider.id, model.id]),
    label: [model.name || model.id, provider.name].join(' · '),
    ...(model.efforts.length && { efforts: model.efforts }),
  }))).slice(0, maxModels);
  const route = source.selected;
  const selected = route && models.find(({ value }) => value === JSON.stringify([route.provider, route.model]));
  return {
    status: 'configured',
    models,
    ...(selected && {
      defaultModel: selected.value,
      defaultModelLabel: selected.label,
      defaultModelStatus: 'reported',
      defaultModelSource: 'tool_config',
    }),
    ...(selected && route.effort && {
      defaultEffort: route.effort,
      defaultEffortLabel: route.effort,
      defaultEffortSource: 'tool_config',
      ...(selected.efforts && { effortOptions: selected.efforts }),
    }),
  };
}
