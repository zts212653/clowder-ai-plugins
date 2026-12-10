import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';

const templateVariable =
  /\$\{(?:base_prompt|agents_md|cwd|cwd_listing|skills|skills_section|plugin_sections|additional_dirs_info|additional_dirs_section|os|shell|windows_notes|reply_style_guide|product_name|role_additional|notify_user_guidance|todo_list_guidance)\}/;

function readSource(home, name) {
  const path = join(home, name);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && name === 'mcp.json') return '';
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 2 * 1024 * 1024 || realpathSync(path) !== path)
    throw new Error('Kimi scoped ACP configuration unavailable');
  return readFileSync(path, 'utf8');
}

export function prepareScopedKimiAcp(input, render) {
  if (input.accountMode !== 'oauth' || input.nativeSessionId || !input.scopedMemberMcp ||
      !input.nativeConfigurationHome || templateVariable.test(input.instructions))
    throw new Error('Kimi scoped ACP is unavailable');
  const home = input.nativeConfigurationHome;
  const modelAlias = input.executionPreferences?.model ?? input.model;
  const config = parse(readSource(home, 'config.toml'));
  const model = config.models?.[modelAlias];
  const provider = config.providers?.[model?.provider];
  if (typeof model?.model !== 'string' || provider?.type !== 'kimi' || provider.oauth?.storage !== 'file' ||
      typeof provider.oauth.key !== 'string' || !provider.oauth.key || provider.api_key || provider.api_key_env)
    throw new Error('Kimi scoped ACP native OAuth model is unavailable');
  if (!render) return { modelAlias, model: model.model };
  const root = join(input.runHome, 'workspace');
  const directory = join(root, '.kimi-code');
  mkdirSync(join(directory, 'agents'), { recursive: true, mode: 0o700 });
  const name = 'member_' + randomUUID().replaceAll('-', '').slice(0, 16);
  const prefix = 'mcp__' + name + '__';
  const instructions = [
    '---', 'name: agent', 'description: Host-scoped member', 'override: true',
    'tools: ' + JSON.stringify([prefix + '*']), 'disallowedTools: ["select_tools"]', 'subagents: []', '---',
    input.instructions, '',
  ].join('\n');
  writeFileSync(join(directory, 'agents', 'agent.md'), instructions, { flag: 'wx', mode: 0o600 });
  const sourceMcp = JSON.parse(readSource(home, 'mcp.json') || '{}');
  const disabled = Object.fromEntries(Object.keys(sourceMcp.mcpServers ?? sourceMcp.servers ?? {}).map((key) => [
    key, { command: process.execPath, args: ['-e', 'process.exit(1)'], enabled: false },
  ]));
  const { name: _sourceName, ...server } = input.scopedMemberMcp;
  writeFileSync(join(directory, 'mcp.json'), JSON.stringify({
    mcpServers: { ...disabled, [name]: { ...server, transport: 'stdio', deferred: false, runtime_id: 'local' } },
  }), { flag: 'wx', mode: 0o600 });
  const active = new AbortController();
  const invalidate = () => active.abort(new Error('Kimi scoped ACP source changed'));
  const watcher = watch(home, (_event, file) => {
    if (!file || file === 'config.toml' || file === 'mcp.json') invalidate();
  });
  watcher.on('error', invalidate);
  return {
    modelAlias, model: model.model, cwd: root, shareDir: home, instructions, scopedServerName: name, signal: active.signal,
    permission(_request, params) {
      const choice = !active.signal.aborted && params.toolCall?.title?.startsWith(prefix) &&
        params.options?.find(({ kind }) => kind === 'allow_once');
      return choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' };
    },
    close() { watcher.close(); },
  };
}
