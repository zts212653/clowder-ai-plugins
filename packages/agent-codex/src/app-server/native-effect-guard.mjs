import { createHash } from 'node:crypto';

export const CODEX_NATIVE_GUARD_HOOK_KEY = '/<session-flags>/config.toml:pre_tool_use:0:0';
const matcher = 'Bash|Edit|Write';
const timeout = 5;
const statusMessage = 'Checking protected effects…';
const quote = value => `'${value.replaceAll("'", `'"'"'`)}'`;

export function nativeEffectGuardHookHash(command, event = 'pre_tool_use', match = matcher) {
  // Codex computes trust over alphabetically ordered keys in the wire identity.
  const identity = { event_name: event, hooks: [
    { async: false, command, statusMessage, timeout, type: 'command' },
  ], matcher: match };
  return 'sha256:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

export function buildCodexNativeEffectGuardArgs({ effects, secrets, nativeShellSafetyCheck }, node = process.execPath) {
  const command = `${quote(node)} ${quote(effects)}`;
  const secretCommand = `${quote(node)} ${quote(secrets)}`;
  const groups = [
    { event: 'PreToolUse', key: 'pre_tool_use', matcher: nativeShellSafetyCheck ? 'Edit|Write' : matcher, command, index: 0 },
    ...(nativeShellSafetyCheck ? [
      { event: 'NativeShellSafetyCheck', key: 'native_shell_safety_check', matcher: '^Bash$', command, index: 0 },
    ] : []),
    { event: 'PreToolUse', key: 'pre_tool_use', matcher: '^Bash$', command: secretCommand, index: 1 },
    { event: 'PostToolUse', key: 'post_tool_use', matcher: '^Bash$', command: secretCommand, index: 0 },
  ];
  const string = JSON.stringify;
  const hookConfig = [
    'hooks={',
    ...[...new Set(groups.map(({ event }) => event))].map(
      event => `${event}=[${groups.filter(group => group.event === event).map(
        ({ matcher, command }) => `{matcher=${string(matcher)},hooks=[{type="command",command=${string(command)},timeout=${timeout},statusMessage=${string(statusMessage)}}]}`,
      ).join(',')}],`,
    ),
    `state={${groups.map(({ key, matcher, command, index }) =>
      `${string(`/<session-flags>/config.toml:${key}:${index}:0`)}={enabled=true,trusted_hash=${string(nativeEffectGuardHookHash(command, key, matcher))}}`,
    ).join(',')}}`,
    '}',
  ].join('');
  return ['--config', 'features.hooks=true', '--config', hookConfig];
}
