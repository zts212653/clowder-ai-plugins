import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const families = [
  [/^(gpt-|o[134](?:$|-|p)|davinci|text-|chatgpt)/i, 'openai'],
  [/^claude/i, 'anthropic'],
  [/^gemini/i, 'google'],
  [/^(moonshot|kimi)/i, 'kimi'],
  [/^deepseek/i, 'deepseek'],
  [/^(glm|chatglm)/i, 'zhipu'],
  [/^(qwen|tongyi)/i, 'dashscope'],
  [/^minimax/i, 'minimax'],
];
const adapters = {
  'openai-responses': '@ai-sdk/openai',
  anthropic: '@ai-sdk/anthropic',
  google: '@ai-sdk/google',
};

export async function prepareOpenCodeAcpConfig(input, env) {
  const path = join(input.runHome, 'opencode.json');
  const model = input.model?.trim();
  const explicit = input.profileSettings?.provider?.trim();
  const index = model?.indexOf('/') ?? -1;
  const prefixed = index > 0 && index < model.length - 1 ? model.slice(0, index) : undefined;
  const provider = explicit || prefixed || (model && families.find(([pattern]) => pattern.test(model))?.[1]);
  const config = { $schema: 'https://opencode.ai/config.json' };
  if (input.secretHook) config.plugin = [pathToFileURL(input.secretHook).href];
  let effective;
  if (provider && model) {
    const name = provider === 'openai' ? 'openai-compat' : provider;
    const prefix = provider + '/';
    const strip = (value) => (value.startsWith(prefix) ? value.slice(prefix.length) : value);
    effective = name + '/' + strip(model);
    const managed = input.accountModels?.authType === 'api_key';
    if (managed && !env.CLOWDER_OPENCODE_API_KEY) throw new Error('OpenCode account key is unavailable');
    const aliases = input.accountModels?.aliases ?? {};
    const models = Object.fromEntries(
      [...(input.accountModels?.models ?? []), model].map((value) => {
        const key = strip(value);
        const alias = Object.hasOwn(aliases, key) && aliases[key].trim();
        return [key, { name: key, ...(alias ? { id: alias } : {}) }];
      }),
    );
    Object.assign(config, {
      model: effective,
      small_model: effective,
      provider: {
        [name]: {
          npm: adapters[provider.toLowerCase()] ?? '@ai-sdk/openai-compatible',
          models,
          options: managed
            ? {
                apiKey: '{env:CLOWDER_OPENCODE_API_KEY}',
                ...(env.CLOWDER_OPENCODE_ENDPOINT ? { baseURL: '{env:CLOWDER_OPENCODE_ENDPOINT}' } : {}),
              }
            : {},
        },
      },
    });
  }
  await mkdir(input.runHome, { recursive: true });
  await writeFile(path, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
  env.OPENCODE_CONFIG = path;
  return effective;
}
