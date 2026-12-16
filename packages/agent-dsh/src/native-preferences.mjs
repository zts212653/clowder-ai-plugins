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

export async function configureNativePreferences(acp, hostSessionId, nativeSessionId, preferences, dataPath, signal, fresh) {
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
  const stored = previous === undefined ? undefined : JSON.parse(previous);
  if (stored !== undefined && (!stored || stored.nativeSessionId !== nativeSessionId ||
      (!stored.unverified && typeof stored.model !== 'string') ||
      (stored.effort !== undefined && typeof stored.effort !== 'string')))
    throw new Error('DeepSeek Harness preference storage does not match the native session');
  const original = current.originalPreferences;
  const audited = !stored && original?.provenance === 'verified_native_defaults' ? original : undefined;
  const legacy = original?.provenance === 'legacy_record' ? original : undefined;
  const baseline = stored?.unverified ? undefined : stored ?? legacy?.baseline;
  const unverified = stored?.unverified === true || (!stored && !baseline &&
    (original?.provenance === 'unverified' || legacy?.modelOverridden || legacy?.effortOverridden));
  if (!audited && unverified && (!preferences.model || !preferences.effort))
    throw new Error('dsh_native_defaults_unavailable: 无法确认 DSH 会话的原生默认模型或强度，原会话已保留。');
  let baselineSaved = stored !== undefined;

  async function saveBaseline() {
    const model = baseline?.model ?? configOption(current, 'model')?.currentValue;
    if (!unverified && (typeof model !== 'string' || !model))
      throw new Error('DeepSeek Harness did not report the original model');
    const snapshot = unverified
      ? { nativeSessionId, unverified: true }
      : {
          nativeSessionId,
          model,
          effort: baseline ? baseline.effort : configOption(current, 'thought_level')?.currentValue,
          ...(baseline?.modelEfforts ? { modelEfforts: baseline.modelEfforts } : {}),
        };
    const temp = file + '.' + randomUUID() + '.tmp';
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
    await rename(temp, file).catch(async (error) => {
      await unlink(temp).catch(() => {});
      throw error;
    });
    baselineSaved = true;
  }

  async function select(category, requested, reset = false) {
    const option = configOption(current, category);
    const value = resolveValue(option, category, requested);
    if (!reset && option.currentValue === value) return false;
    if (!audited && !baselineSaved) await saveBaseline();
    const confirmed = await acp.setConfiguration({ hostSessionId, configId: option.id, value }, signal);
    if (confirmed?.nativeSessionId !== nativeSessionId || configOption(confirmed, category)?.currentValue !== value)
      throw new Error('DeepSeek Harness did not confirm the ' + category + ' change');
    current = confirmed;
    return true;
  }

  const model = preferences.model || audited?.model || baseline?.model;
  if (audited) {
    await select('model', model, !preferences.effort);
    if (preferences.effort) await select('thought_level', preferences.effort);
    return configOption(current, 'model')?.currentValue;
  }
  const selected = model === undefined ? false : await select('model', model);
  const modelValue = configOption(current, 'model')?.currentValue;
  const effort = preferences.effort || (modelValue === baseline?.model ? baseline?.effort :
    baseline?.modelEfforts?.find(([name]) => name === modelValue)?.[1]);
  if (effort !== undefined) {
    await select('thought_level', effort);
  } else if (
    preferences.model && baseline?.model !== undefined && modelValue !== baseline.model &&
    !selected && configOption(current, 'thought_level')
  ) {
    // DSH's model setter clears that model's reasoning override, even when reselecting the same advertised value.
    await select('model', modelValue, true);
  }
  if (fresh && !baselineSaved && configOption(current, 'model')?.currentValue) await saveBaseline();
  return configOption(current, 'model')?.currentValue;
}
