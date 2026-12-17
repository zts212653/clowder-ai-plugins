export const DAY_MS = 24 * 60 * 60 * 1000;

/** Default LAN port for the phone gateway. */
export const DEFAULT_PORT = 48124;
/** Ports the gateway must never take: the Cat Café web/API pair and the Redis instances. */
export const FORBIDDEN_PORTS: ReadonlySet<number> = new Set([3001, 3002, 3011, 3012, 4111, 6379, 6397, 6398, 6399]);

/** Local Cat Café API and web origins; the gateway only ever calls loopback. */
export const UPSTREAM_API_BASE = 'http://127.0.0.1:3002';
export const UPSTREAM_WEB_BASE = 'http://127.0.0.1:3001';

/** One-time pairing code lifetime. */
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
/** Failed pairing attempts allowed per minute before the endpoint answers 429. */
export const PAIR_FAILURES_PER_MINUTE = 10;

/** SSE */
export const SSE_PING_MS = 15_000;
export const SSE_RING_SIZE = 1000;
/** Bytes a stalled event stream may hold unsent before the gateway drops it (the phone resumes with Last-Event-ID). */
export const SSE_MAX_PENDING_BYTES = 1024 * 1024;

/** At most one `status` event per conversation per this interval. */
export const STATUS_THROTTLE_MS = 1000;
/** `home` events are coalesced: debounce, then at most one per interval. */
export const HOME_DEBOUNCE_MS = 400;
export const HOME_MIN_INTERVAL_MS = 2000;

/** Periodic reconciliation with the REST truth. */
export const EXECUTIONS_POLL_MS = 30_000;
/** The host's home data (stars and waiting items) is re-read this often, and soon after anything that changes waiting. */
export const HOME_DATA_POLL_MS = 60_000;
export const HOME_DATA_DEBOUNCE_MS = 500;
export const THREADS_POLL_MS = 5 * 60_000;
export const GROUPS_POLL_MS = 60_000;
export const CATS_POLL_MS = 10 * 60_000;

/** Device last-seen writes to storage are throttled to this interval. */
export const DEVICE_SEEN_WRITE_MS = 5 * 60_000;
/** Device list cache lifetime; a revoked key stops working within this time even if a hook was missed. */
export const DEVICE_CACHE_MS = 10_000;

/** Messages returned when a conversation is opened, and the bounds for paging. */
export const CONVERSATION_PAGE = 40;
export const MESSAGES_PAGE_DEFAULT = 30;
export const MESSAGES_PAGE_MAX = 100;
/** Page size for the second-layer full list. */
export const ALL_PAGE = 50;

/** Home rows: the first stars are the home list, the rest fold under one row unless pinned (protocol v1, "Home"). */
export const HOME_ROWS = 12;
/** How many stars the gateway asks the host for. */
export const HOME_DATA_LIMIT = 24;
/**
 * From a host without owner times (`GET /api/home/owner-times`), once per start its home data is read with
 * this many stars (the most its route gives) for the owner's last word in each: every thread he spoke in
 * within the host's window scores, but the reply is cut by score at this many.
 */
export const OWNER_TIMES_LIMIT = 200;

/** Request body ceiling for phone requests (a long dictated message is well under this). */
export const MAX_BODY_BYTES = 512 * 1024;
/** The ceiling for a message send alone: up to 4 pictures of 10 MB, base64 in JSON (about 54 MB), and the text. */
export const SEND_BODY_MAX_BYTES = 60 * 1024 * 1024;
