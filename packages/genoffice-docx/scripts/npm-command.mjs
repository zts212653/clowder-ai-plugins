import { dirname, join } from 'node:path';

const npmCli = process.env.CLOWDER_ARTIFACT_NPM_CLI
  ?? (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : undefined);
export const npmCommand = npmCli ? process.execPath : 'npm';
export const npmArgs = npmCli ? [npmCli] : [];
