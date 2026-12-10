import type { PluginThreadHost } from '../module-host.js';

const unexpected = async () => {
  throw new Error('This fixture does not perform thread operations');
};

export const unusedThreadHost: PluginThreadHost = {
  get: unexpected,
  list: unexpected,
  readMessages: unexpected,
  getCats: unexpected,
  addParticipants: unexpected,
  create: unexpected,
  update: unexpected,
};
