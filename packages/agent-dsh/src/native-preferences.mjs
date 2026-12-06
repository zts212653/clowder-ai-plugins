import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const optionIds = {
  model: 'model',
  thought_level: 'reasoning_effort',
};

function configOption(configuration, category) {
  return configuration.configOptions?.find((choice) =>
    choice.category === category || choice.id === optionIds[category]);
}

function choices(options = []) {
  return options.flatMap((option) => typeof option.value === 'string' ? [option] : choices(option.options));
}

function resolveValue(option, category, requested) {
  const available = choices(option?.options);
  const exact = available.filter(({ value }) => value === requested);
  const matches = exact.length || category !== 'model'
    ? exact
    : available.filter(({ name, value }) => name === requested || value.endsWith(',' + JSON.stringify(requested) + ']'));
  if (matches.length !== 1)
    throw new Error('DeepSeek Harness did not advertise the saved ' + category + ' option');
  return matches[0].value;
}

export async function configureNativePreferences(acp, hostSessionId, nativeSessionId, preferences, dataPath, signal) {
  let current = await acp.readConfiguration(hostSessionId, signal);
  if (current?.nativeSessionId !== nativeSessionId)
    throw new Error('DeepSeek Harness returned configuration for a different native session');
  if (!/^[a-f0-9]{64}$/.test(current.preferenceScope ?? '') || !dataPath || !isAbsolute(dataPath))
    throw new Error('DeepSeek Harness preference storage is unavailable');
  const directory = join(dataPath, 'acp-preferences-v1');
  const file = join(directory, current.preferenceScope + '.json');
  const previous = await readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const baseline = previous === undefined ? undefined : JSON.parse(previous);
  if (baseline !== undefined && (!baseline || baseline.nativeSessionId !== nativeSessionId ||
      typeof baseline.model !== 'string' || (baseline.effort !== undefined && typeof baseline.effort !== 'string')))
    throw new Error('DeepSeek Harness preference storage does not match the native session');
  let baselineSaved = baseline !== undefined;

  async function select(category, requested, reset = false) {
    const option = configOption(current, category);
    const value = resolveValue(option, category, requested);
    if (!reset && option.currentValue === value) return false;
    if (!baselineSaved) {
      const model = configOption(current, 'model')?.currentValue;
      if (typeof model !== 'string' || !model)
        throw new Error('DeepSeek Harness did not report the original model');
      const effort = configOption(current, 'thought_level')?.currentValue;
      const temp = file + '.' + randomUUID() + '.tmp';
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify({ nativeSessionId, model, effort }), { flag: 'wx', mode: 0o600 });
      await rename(temp, file).catch(async (error) => {
        await unlink(temp).catch(() => {});
        throw error;
      });
      baselineSaved = true;
    }
    const confirmed = await acp.setConfiguration({ hostSessionId, configId: option.id, value }, signal);
    if (confirmed?.nativeSessionId !== nativeSessionId || configOption(confirmed, category)?.currentValue !== value)
      throw new Error('DeepSeek Harness did not confirm the ' + category + ' change');
    current = confirmed;
    return true;
  }

  const model = preferences.model || baseline?.model;
  const selected = model === undefined ? false : await select('model', model);
  const modelValue = configOption(current, 'model')?.currentValue;
  const effort = preferences.effort || (modelValue === baseline?.model ? baseline?.effort : undefined);
  if (effort !== undefined) {
    await select('thought_level', effort);
  } else if (
    preferences.model && baseline?.model !== undefined && modelValue !== baseline.model &&
    !selected && configOption(current, 'thought_level')
  ) {
    // DSH's model setter clears that model's reasoning override, even when reselecting the same advertised value.
    await select('model', modelValue, true);
  }
}
