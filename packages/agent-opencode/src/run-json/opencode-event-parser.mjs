// Protocol logic from agent-access-plugin/src/runtime/opencode-event-parser.ts.
const IGNORED = {
    kind: 'ignored'
};
function asEvent(value) {
    if (typeof value !== 'object' || value === null) return null;
    const event = value;
    return typeof event.type === 'string' ? event : null;
}
function readTimestamp(event) {
    return typeof event.timestamp === 'number' ? event.timestamp : Date.now();
}
function readError(event) {
    const data = event.error?.data;
    const message = data?.message ?? event.error?.message ?? event.error?.name ?? 'opencode error';
    const statusCode = typeof data?.statusCode === 'number' && Number.isInteger(data.statusCode) ? data.statusCode : undefined;
    return {
        message,
        ...statusCode !== undefined ? {
            statusCode
        } : {}
    };
}
function readUsage(event) {
    const tokens = event.part?.tokens;
    const freshInput = tokens?.input;
    const cacheRead = tokens?.cache?.read;
    const cacheWrite = tokens?.cache?.write;
    const output = tokens?.output;
    const total = tokens?.total;
    const cost = typeof event.part?.cost === 'number' ? event.part.cost : undefined;
    const hasInput = freshInput != null || cacheRead != null || cacheWrite != null;
    const totalInput = hasInput ? (freshInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) : undefined;
    if (totalInput == null && output == null && total == null) return null;
    return {
        ...totalInput != null ? {
            inputTokens: totalInput,
            lastTurnInputTokens: totalInput
        } : {},
        ...output != null ? {
            outputTokens: output
        } : {},
        ...total != null ? {
            totalTokens: total
        } : {},
        ...cacheRead ? {
            cacheReadTokens: cacheRead
        } : {},
        ...cacheWrite ? {
            cacheCreationTokens: cacheWrite
        } : {},
        ...cost != null ? {
            costUsd: cost
        } : {}
    };
}
export function normalizeOpenCodeEvent(value) {
    const event = asEvent(value);
    if (!event) return IGNORED;
    const timestamp = readTimestamp(event);
    switch(event.type){
        case 'step_start':
            return event.sessionID ? {
                kind: 'session_init',
                sessionId: event.sessionID,
                timestamp
            } : IGNORED;
        case 'text':
            {
                const text = event.part?.text;
                if (typeof text !== 'string' || text.length === 0) return IGNORED;
                return event.part?.type === 'reasoning' ? {
                    kind: 'thinking',
                    text,
                    timestamp
                } : {
                    kind: 'text',
                    text,
                    timestamp
                };
            }
        case 'reasoning':
            {
                const text = event.part?.text;
                if (typeof text !== 'string' || text.length === 0) return IGNORED;
                return {
                    kind: 'thinking',
                    text,
                    timestamp
                };
            }
        case 'tool_use':
            {
                const input = event.part?.state?.input;
                return {
                    kind: 'tool',
                    name: event.part?.tool ?? 'unknown',
                    ...input ? {
                        input
                    } : {},
                    timestamp
                };
            }
        case 'error':
            {
                const { message, statusCode } = readError(event);
                return {
                    kind: 'error',
                    message,
                    ...statusCode !== undefined ? {
                        statusCode
                    } : {},
                    timestamp
                };
            }
        case 'step_finish':
            {
                const usage = readUsage(event);
                return usage ? {
                    kind: 'usage',
                    usage,
                    timestamp
                } : IGNORED;
            }
        default:
            return IGNORED;
    }
}
