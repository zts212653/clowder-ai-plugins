import { isAcpTokenCount } from '../../../acp-runtime-utils/src/usage.mjs';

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
function readUsage(event) {
    const tokens = event.part?.tokens;
    const freshInput = isAcpTokenCount(tokens?.input) ? tokens.input : undefined;
    const cacheRead = isAcpTokenCount(tokens?.cache?.read) ? tokens.cache.read : undefined;
    const cacheWrite = isAcpTokenCount(tokens?.cache?.write) ? tokens.cache.write : undefined;
    const output = isAcpTokenCount(tokens?.output) ? tokens.output : undefined;
    const total = isAcpTokenCount(tokens?.total) ? tokens.total : undefined;
    const cost = Number.isFinite(event.part?.cost) && event.part.cost >= 0 ? event.part.cost : undefined;
    const hasInput = freshInput != null || cacheRead != null || cacheWrite != null;
    const sum = (freshInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    const totalInput = hasInput && isAcpTokenCount(sum) ? sum : undefined;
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
            return { kind: 'error', timestamp };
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
