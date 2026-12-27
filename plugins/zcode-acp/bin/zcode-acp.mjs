#!/usr/bin/env node
// zcode-acp: ACP agent on stdin/stdout, backed by the ZCode CLI app-server.
// stdout carries protocol messages only; diagnostics go to stderr.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ZcodeAcpBridge } from '../src/bridge.mjs';
import { DEFAULT_DENIED_TOOLS, ZCODE_MODE_IDS } from '../src/mapping.mjs';
import { DEFAULT_PROVIDER_TEMPLATE, DEFAULT_ZCODE_CLI, defaultDataDir } from '../src/zcode-runtime.mjs';

const { version } = JSON.parse(readFileSync(new URL('../clowder-plugin.json', import.meta.url), 'utf8'));

const HELP = `zcode-acp ${version} — Agent Client Protocol bridge for the ZCode CLI

Usage: zcode-acp [options]

Provider (the key never goes on the command line):
  API key from ZCODE_ACP_API_KEY, else from --api-key-file (default <data-dir>/api-key)
  --provider-file <path>     JSON {"providers":[{template|baseUrl+apiType+models, apiKey}]}; repeatable.
                             A missing file is skipped; ZCODE_ACP_PROVIDER_FILE replaces every other source
  --provider-template <id>   template from ZCode's zcode-builtin.json (default ${DEFAULT_PROVIDER_TEMPLATE},
                             the Z.ai Coding Plan; e.g. bigmodel-api, zai-standard-api, deepseek)
  --base-url <url>           override the template endpoint, or define a custom provider
  --api-type <type>          anthropic-messages | openai-chat-completions | openai-responses
  --models <a,b,...>         model ids (required for a custom provider)

Behaviour:
  --mode <mode>              ${ZCODE_MODE_IDS.join(' | ')} (default build: asks before side effects)
  --deny-tools <a,b,...>     tools removed from every session (default: ${DEFAULT_DENIED_TOOLS.join(',')});
                             pass "" to remove none
  --allow-project-rules      also offer ZCode's "always allow in this project" (stored in ZCode's DB)
  --keep-zcode-plugins       keep ZCode's official desktop plugins enabled in the bridge home
                             (by default they are disabled: viewer/publishing MCP servers per session)

Locations:
  --data-dir <dir>           private ZCode home for the bridge (default ${defaultDataDir()})
  --zcode-cli <path>         zcode.cjs (default ${DEFAULT_ZCODE_CLI})
  --builtin-provider-config <path>   zcode-builtin.json (default: next to zcode.cjs)
  --zcode-node <path>        Node binary for zcode.cjs (default: this Node; needs node:sqlite)

  -h, --help                 show this help
  -v, --version              print the version
`;

function list(value) {
  if (value === undefined) return undefined;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parse(argv) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      'data-dir': { type: 'string' },
      'api-key-file': { type: 'string' },
      'provider-file': { type: 'string', multiple: true },
      'provider-template': { type: 'string' },
      'base-url': { type: 'string' },
      'api-type': { type: 'string' },
      models: { type: 'string' },
      mode: { type: 'string' },
      'deny-tools': { type: 'string' },
      'allow-project-rules': { type: 'boolean' },
      'keep-zcode-plugins': { type: 'boolean' },
      'zcode-cli': { type: 'string' },
      'builtin-provider-config': { type: 'string' },
      'zcode-node': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.mode !== undefined && !ZCODE_MODE_IDS.includes(values.mode)) {
    throw new Error(`--mode must be one of ${ZCODE_MODE_IDS.join(', ')}`);
  }
  return {
    help: values.help === true,
    version: values.version === true,
    options: {
      dataDir: values['data-dir'],
      apiKeyFile: values['api-key-file'],
      providerFiles: values['provider-file'],
      providerTemplate: values['provider-template'],
      baseUrl: values['base-url'],
      apiType: values['api-type'],
      models: list(values.models),
      mode: values.mode ?? 'build',
      deniedTools: list(values['deny-tools']),
      allowProjectRules: values['allow-project-rules'] === true,
      keepZcodePlugins: values['keep-zcode-plugins'] === true,
      zcodeCli: values['zcode-cli'],
      builtinProviderConfig: values['builtin-provider-config'],
      zcodeNode: values['zcode-node'],
      debug: process.env.ZCODE_ACP_DEBUG === '1',
    },
  };
}

const log = (line) => process.stderr.write(`[zcode-acp] ${line}\n`);

let parsed;
try {
  parsed = parse(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`zcode-acp: ${error.message}\n\n${HELP}`);
  process.exit(2);
}
if (parsed.help) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (parsed.version) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

// macOS pipes are asynchronous: let the last protocol message flush before exiting.
const exit = (code) => process.stdout.write('', () => process.exit(code));
const bridge = new ZcodeAcpBridge({ options: parsed.options, input: process.stdin, output: process.stdout, log, version, exit });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`received ${signal}`);
    void bridge.shutdown(0);
  });
}
