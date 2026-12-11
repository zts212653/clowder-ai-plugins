import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const effortSuffix = /-(none|low|medium|high|xhigh|max)$/;
const maxModels = 256;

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
  run = (command, args) => exec(command, args, { timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true }),
  home = process.env.AGY_HOME?.trim() || join(homedir(), '.gemini'),
} = {}) {
  const { stdout } = await run('agy', ['models']);
  const models = parseAgyModels(stdout).slice(0, maxModels);
  const settings = await readFile(join(home, 'antigravity-cli', 'settings.json'), 'utf8')
    .then((value) => JSON.parse(value))
    .catch(() => undefined);
  const configured = typeof settings?.model === 'string' ? settings.model.trim() : '';
  const selected = models.find(({ label }) => label === configured)
    ?? models.find(({ value }) => value === configured)
    ?? models[0];
  const effort = selected && effortSuffix.exec(selected.value)?.[1];
  return {
    status: models.length ? 'live' : 'unavailable',
    models: models.map(({ value, label }) => ({ value, label })),
    ...(selected && {
      defaultModel: selected.value,
      defaultModelLabel: selected.label,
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
