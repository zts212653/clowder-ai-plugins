function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : null;
}
export function parseAgyToolFields(value) {
  const anomalies = [];
  const invalid = (field) => {
    anomalies.push({
      kind: 'invalid_tool_evidence',
      detail: `unrecognized ${field}`,
    });
  };
  const info = asRecord(value);
  if (value != null && !info) invalid('tool_info');
  const parameters = asRecord(info?.parameters);
  if (info?.parameters != null && !parameters) invalid('tool_info.parameters');
  const output = typeof info?.output === 'string' ? info.output : null;
  if (info?.output != null && output === null) invalid('tool_info.output');
  const error = asRecord(info?.error);
  const message =
    typeof error?.message === 'string' && error.message.trim()
      ? error.message
      : null;
  if (info?.error != null && message === null) invalid('tool_info.error');
  return {
    toolParameters: parameters,
    toolOutput: output,
    toolErrorMessage:
      message ??
      (anomalies.length > 0
        ? 'Native tool result unconfirmed: unreadable tool evidence.'
        : null),
    anomalies,
  };
}
const SUBAGENT_REQUEST_FIELDS = ['type_name', 'role', 'initial_prompt'];
const isNonemptyString = (value) => typeof value === 'string' && value.trim().length > 0;

export function joinAgySubagentOutputs(receipts, genericOutput) {
  const parts = [...new Set([...receipts, genericOutput].filter((part) => part !== null && part !== ''))];
  return parts.length ? parts.join('\n\n') : null;
}

/** A child reference acknowledges a launch. It does not contain the child's result. */
export function parseAgySubagentFields(value, state) {
  const info = asRecord(value);
  const children = Array.isArray(info?.subagents) ? info.subagents : [];
  const invalid = value !== undefined && !children.length ? ['subagent_info.subagents'] : [];
  const references = [];
  const complete = children.map((entry) => {
    const child = asRecord(entry);
    if (!child) {
      invalid.push('subagent_info.subagents[]');
      return false;
    }
    const missing = [...SUBAGENT_REQUEST_FIELDS, 'conversation_id', 'log_uri'].filter((key) => {
      const required = state === 'ACTIVE' && SUBAGENT_REQUEST_FIELDS.includes(key);
      return (required || child[key] !== undefined) && !isNonemptyString(child[key]);
    });
    const workspaces = child.workspace_uris;
    const validWorkspaces = Array.isArray(workspaces) && workspaces.every((uri) => typeof uri === 'string');
    if (workspaces !== undefined && !validWorkspaces) missing.push('workspace_uris');
    invalid.push(...missing.map((key) => `subagent_info.subagents[].${key}`));
    const receipt = {
      ...(isNonemptyString(child.conversation_id) ? { conversation_id: child.conversation_id } : {}),
      ...(isNonemptyString(child.log_uri) ? { log_uri: child.log_uri } : {}),
      ...(validWorkspaces && workspaces.length ? { workspace_uris: workspaces } : {}),
    };
    if (Object.keys(receipt).length) references.push(receipt);
    return SUBAGENT_REQUEST_FIELDS.every((key) => isNonemptyString(child[key]));
  });
  return {
    toolParameters: complete.length && complete.every(Boolean) ? info : null,
    toolOutput: references.length ? JSON.stringify({ subagents: references }) : null,
    toolErrorMessage: invalid.length
      ? 'Native subagent invocation unconfirmed: unreadable launch evidence.'
      : state === 'ERROR' ? 'Native subagent invocation failed.' : null,
    anomalies: invalid.map((field) => ({ kind: 'invalid_tool_evidence', detail: `unrecognized ${field}` })),
  };
}

export function parseAgyResultFields(result) {
  const anomalies = [];
  const error = typeof result.error === 'string' ? result.error : null;
  if (result.error != null && error === null) {
    anomalies.push({
      kind: 'invalid_result_evidence',
      detail: 'unrecognized result.error',
    });
  }
  const deniedActions = [];
  const denied = result.denied_actions;
  const invalidDenial = () => {
    anomalies.push({
      kind: 'invalid_denial_evidence',
      detail: 'unrecognized result.denied_actions',
    });
  };
  if (denied != null) {
    if (!Array.isArray(denied)) invalidDenial();
    else {
      for (const entry of denied) {
        const record = asRecord(entry);
        if (
          !record ||
          typeof record.action !== 'string' ||
          !record.action.trim()
        ) {
          invalidDenial();
          continue;
        }
        deniedActions.push({
          action: record.action,
          displayName:
            typeof record.display_name === 'string'
              ? record.display_name
              : record.action,
        });
      }
    }
  }
  return {
    error,
    deniedActions,
    anomalies,
  };
}

/** Native tool identities must remain exact when exposed to Host custody. */
export function agyMcpToolName(toolName, parameters) {
  if (toolName !== 'call_mcp_tool' || !parameters) return;
  const { ServerName, ToolName } = parameters;
  const part = /^[A-Za-z0-9_.-]+$/;
  if (typeof ServerName !== 'string' || !part.test(ServerName) ||
      typeof ToolName !== 'string' || !part.test(ToolName)) return;
  const name = 'mcp:' + ServerName + '/' + ToolName;
  if (name.length <= 512) return name;
}
