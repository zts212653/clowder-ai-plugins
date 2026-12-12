import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const pendingModels = new Map();
const effortSuffix = /-(none|low|medium|high|xhigh|max)$/;
const effortLabel = /\s*\((none|low|medium|high|xhigh|max)\)$/i;
const maxModels = 256;

function modelFamily(model) {
  const effort = effortSuffix.exec(model.value)?.[1];
  if (!effort || effortLabel.exec(model.label)?.[1].toLowerCase() !== effort)
    return { id: model.value, label: model.label };
  return { id: model.value.slice(0, -effort.length - 1), label: model.label.replace(effortLabel, ''), effort };
}

// Keep the native ID for compatibility with saved members and existing sessions.
export function applyAgyEffort(model, effort) {
  return model && /^(none|low|medium|high|xhigh|max)$/.test(effort) && effortSuffix.test(model)
    ? model.replace(effortSuffix, '-' + effort)
    : model;
}

export function parseAgyModels(output) {
  const seen = new Set();
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^(\S+)\t+(.+?)\s*$/.exec(line);
    if (!match || seen.has(match[1])) return [];
    seen.add(match[1]);
    return [{ value: match[1], label: match[2] }];
  });
}

export async function readAgyCatalog({
  run = exec,
  home = process.env.AGY_HOME?.trim() || join(homedir(), '.gemini'),
} = {}) {
  // Several onboarding roles can ask for the same native account at once. Share
  // only the running CLI, so a refresh always observes current login and models.
  let pending = pendingModels.get(home);
  if (!pending) {
    pending = run('agy', ['models'], {
      // Allow a cold Windows CLI to start under load inside the 25s setup window.
      timeout: process.platform === 'win32' ? 18_000 : 10_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }).finally(() => pendingModels.delete(home));
    pendingModels.set(home, pending);
  }
  const { stdout } = await pending;
  const models = parseAgyModels(stdout).slice(0, maxModels);
  const settings = await readFile(join(home, 'antigravity-cli', 'settings.json'), 'utf8')
    .then((value) => JSON.parse(value))
    .catch(() => undefined);
  const configured = typeof settings?.model === 'string' ? settings.model.trim() : '';
  const selected = models.find(({ label }) => label === configured)
    ?? models.find(({ value }) => value === configured)
    ?? models[0];
  const families = Map.groupBy(models, (model) => modelFamily(model).id);
  const grouped = Array.from(families.values(), (variants) => {
    const representative = variants.includes(selected) ? selected : variants[0];
    const { label, effort } = modelFamily(representative);
    const info = { value: representative.value, label };
    if (!effort) return info;
    const efforts = variants.flatMap((variant) => {
      const value = modelFamily(variant).effort;
      return value ? [{ value, label: value }] : [];
    });
    return { ...info, defaultEffort: effort, efforts };
  });
  const effort = selected && modelFamily(selected).effort;
  return {
    status: models.length ? 'live' : 'unavailable',
    models: grouped,
    ...(selected && {
      defaultModel: selected.value,
      defaultModelLabel: modelFamily(selected).label,
      defaultModelStatus: 'reported',
      defaultModelSource: 'tool_config',
    }),
    ...(effort && {
      defaultEffort: effort,
      defaultEffortLabel: effort,
      defaultEffortSource: 'tool_config',
    }),
  };
}
