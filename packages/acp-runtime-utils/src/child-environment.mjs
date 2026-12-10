/** Node runtime controls that belong to the Host's isolation fence, not to agent CLIs. */
const HOST_NODE_OPTION = /^--(?:experimental-)?permission(?:=|$)|^--allow-[a-z-]+(?:=|$)/;

function splitOptions(value) {
  const tokens = [];
  let current = '';
  let quote;
  for (const char of value) {
    if (quote !== undefined) {
      current += char;
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      current += char;
      quote = char;
    } else if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Remove Host-only Node permission flags from NODE_OPTIONS while keeping every other operator
 * option. Agent CLIs and the Node scripts they spawn must not inherit `--permission`/`--allow-*`:
 * those flags emit SecurityWarning noise on stderr and deny access to paths the CLI needs.
 */
export function sanitizeChildNodeOptions(value) {
  if (!value) return undefined;
  const kept = splitOptions(value).filter((token) => !HOST_NODE_OPTION.test(token.replace(/^['"]|['"]$/g, '')));
  return kept.length ? kept.join(' ') : undefined;
}

/** Copy an environment for an external agent CLI with Host-only Node controls removed. */
export function childEnvironment(env) {
  const child = { ...env };
  const sanitized = sanitizeChildNodeOptions(child.NODE_OPTIONS);
  if (sanitized === undefined) delete child.NODE_OPTIONS;
  else child.NODE_OPTIONS = sanitized;
  return child;
}
