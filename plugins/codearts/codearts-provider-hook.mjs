// CodeArts-side plugin that keeps custom providers (synced by Clowder or
// other tools) on CodeArts' `enabled_providers` whitelist across restarts.
//
// Important CodeArts quirk: every export of a CodeArts plugin file MUST be a
// function — any non-function export silently disables the entire plugin.
export async function ClowderCodeArtsProviders() {
  return {
    config: async (cfg) => {
      const providers = Object.keys(cfg?.provider || {});
      if (providers.length === 0) return;
      if (Array.isArray(cfg.enabled_providers)) {
        cfg.enabled_providers = Array.from(new Set([...cfg.enabled_providers, ...providers]));
      }
    },
  };
}
