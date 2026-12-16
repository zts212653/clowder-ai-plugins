import { pathToFileURL } from 'node:url';

export async function startBundledClaudeSdk(path = process.env.CLOWDER_CLAUDE_SDK_TEST_BUNDLE) {
  const entrypoint = path ? pathToFileURL(path) : new URL('../../dist/entrypoint.mjs', import.meta.url);
  const { default: plugin } = await import(entrypoint.href);
  const { actions, stop } = await plugin.create().start();
  const prefix = 'claude-code.';
  return {
    actions: Object.fromEntries(
      Object.entries(actions)
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, action]) => [name.slice(prefix.length), (input, context) => action(
          input && typeof input === 'object' ? { ...input, carrier: 'sdk' } : input,
          context,
        )]),
    ),
    stop,
  };
}
