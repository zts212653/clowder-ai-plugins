import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

const databaseName = /^opencode(?:[-_.][\w-]+)?\.db$/;
const localDataPath = (home) => join(home, '.local', 'share');

function nativeCandidates(environment, home) {
  const roots = [
    environment.XDG_DATA_HOME,
    environment.LOCALAPPDATA,
    process.platform === 'darwin' && home && join(home, 'Library', 'Application Support'),
    home && localDataPath(home),
  ].filter(Boolean);
  return [...new Set(roots)].flatMap((root) => {
    const directory = join(root, 'opencode');
    try {
      if (relative(directory, realpathSync(directory)) || !lstatSync(directory).isDirectory()) return [];
      return [
        join(directory, 'opencode.db'),
        ...readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile() && databaseName.test(entry.name))
          .map((entry) => join(directory, entry.name))
          .sort(),
      ];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }
  });
}

/** Database overrides arrive as exact physical files already validated by Host. */
export function resolveOpenCodeHistoryPath({ nativeEnvironment: env = {}, hostHome, profileHome, useNativeHistoryHome }) {
  const home = useNativeHistoryHome ? hostHome : profileHome;
  const bound = Object.hasOwn(env, 'CAT_CAFE_OPENCODE_DATA_HOME');
  let candidates;
  if (bound) {
    const dataHome = env.CAT_CAFE_OPENCODE_DATA_HOME;
    if (!dataHome || Object.hasOwn(env, 'OPENCODE_DB') || Object.hasOwn(env, 'OPENCODE_DATA_DIR') ||
        Object.hasOwn(env, 'OPENCODE_CONFIG_DIR') || Object.hasOwn(env, 'OPENCODE_CONFIG'))
      throw new Error('OpenCode session index unavailable');
    candidates = [join(dataHome, 'opencode', 'opencode.db')];
  } else {
    candidates = [env.OPENCODE_DB, ...nativeCandidates(env, home)].filter(Boolean);
  }
  for (const path of candidates) {
    if (!isAbsolute(path)) throw new Error('OpenCode session index unavailable');
    try {
      const file = lstatSync(path);
      if (!file.isFile() || relative(path, realpathSync(path))) throw new Error('OpenCode session index is linked');
      return path;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('OpenCode session index unavailable');
}
