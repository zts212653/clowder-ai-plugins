// Protocol logic from agent-access-plugin/src/runtime/opencode-launch-arguments.ts.
const AUTO_APPROVE_FLAG_ALIASES = new Set([
    '--auto',
    '--dangerously-skip-permissions',
    '--yolo',
    '--no-auto',
    '--no-yolo',
    '--no-dangerously-skip-permissions'
]);
function cliFlagName(part) {
    if (!part.startsWith('-')) return null;
    const equalsIndex = part.indexOf('=');
    return equalsIndex > 0 ? part.slice(0, equalsIndex) : part;
}
function splitUserCliArgs(cliConfigArgs) {
    const parts = [];
    for (const arg of cliConfigArgs ?? [])parts.push(...arg.trim().split(/\s+/));
    return parts;
}
function userControlsAutoApprove(userFlags) {
    return Array.from(AUTO_APPROVE_FLAG_ALIASES).some((flag)=>userFlags.has(flag));
}
export function buildOpenCodeLaunchArguments(input) {
    const args = [
        'run',
        ...input.transportArgs ?? []
    ];
    const managedArgvFlags = [];
    if (input.readOnly) {
        if (input.pureSupported) {
            args.push('--pure');
            managedArgvFlags.push('--pure');
        }
        args.push('--agent', input.readOnlyAgent);
    }
    if (input.sessionId) args.push('--session', input.sessionId);
    if (input.model) args.push('-m', input.model);
    args.push('--format', 'json');
    if (input.approvalFlag) {
        args.push(input.approvalFlag);
        managedArgvFlags.push(input.approvalFlag);
    }
    const userParts = splitUserCliArgs(input.cliConfigArgs);
    const userFlags = new Set(userParts.map(cliFlagName).filter((flag)=>flag !== null));
    const userControlsApproval = userControlsAutoApprove(userFlags);
    const deduped = [];
    for(let i = 0; i < args.length; i++){
        const part = args[i];
        if (part === undefined) continue;
        const flagName = cliFlagName(part);
        if (flagName !== null && (userFlags.has(flagName) || flagName === input.approvalFlag && userControlsApproval)) {
            if (i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
            continue;
        }
        deduped.push(part);
    }
    deduped.push(...userParts, '--', input.prompt);
    return {
        args: deduped,
        managedArgvFlags
    };
}
