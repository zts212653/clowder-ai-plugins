import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';

/**
 * Connector-owned reminder authorization.
 *
 * Raw WeChat identifiers and context tokens never leave this module. Callers
 * receive opaque target references; every test, confirmation and delivery
 * rechecks the current login generation and exact private-chat target.
 */

// v1 also contained unverified contacts from ordinary inbound messages.
export const NOTIFICATION_STATE_KEY = 'weixin.notification.v2';
const PAIRING_TTL_MS = 5 * 60_000;
const PAIRING_MAX_ATTEMPTS = 5;
const TEST_TTL_MS = 10 * 60_000;
const STALE_SENDING_MS = 60_000;
const MAX_TARGETS = 50;
const MAX_TESTS = 20;
const MAX_DELIVERIES = 40;

type TestState = 'sending' | 'accepted' | 'failed' | 'unknown';
type DeliveryState = 'sending' | 'accepted' | 'failed' | 'unknown';

interface NotificationAuth {
  generation: string;
  tokenFingerprint: string;
  createdAt: number;
}

interface NotificationTarget {
  targetRef: string;
  chatId: string;
  createdAt: number;
  lastSeenAt: number;
}

interface PairingRecord {
  pairingId: string;
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  consumedAt?: number;
  targetRef?: string;
  expired?: boolean;
}

interface TestRecord {
  testId: string;
  requestId: string;
  targetRef: string;
  generation: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  state: TestState;
  superseded?: boolean;
  reason?: string;
}

interface Confirmation {
  targetRef: string;
  generation: string;
  testId: string;
  confirmedAt: number;
}

interface DeliveryRecord {
  requestId: string;
  targetRef: string;
  generation: string;
  state: DeliveryState;
  createdAt: number;
}

interface NotificationState {
  version: 1;
  auth: NotificationAuth | null;
  authInvalidAt: number;
  targets: NotificationTarget[];
  pairings: PairingRecord[];
  tests: TestRecord[];
  confirmations: Confirmation[];
  deliveries: DeliveryRecord[];
}

export interface NotificationStorage {
  get(key: string): Promise<{ value: unknown; revision: number } | undefined>;
  compareAndSet(
    key: string,
    expectedRevision: number | null,
    value: unknown,
  ): Promise<{ applied: boolean; revision?: number }>;
}

export interface NotificationInspection {
  loggedIn: boolean;
  authInvalid: boolean;
  generation: string | null;
  targets: Array<{
    targetRef: string;
    label: string;
    shortId: string;
    available: boolean;
  }>;
  binding: {
    state:
      | 'active'
      | 'needs_login'
      | 'auth_changed'
      | 'target_missing'
      | 'temporarily_unavailable'
      | 'not_confirmed';
  } | null;
  test: {
    state: TestState | 'expired' | 'superseded';
    expiresAt: number;
    confirmed: boolean;
  } | null;
}

export class NotificationTargetError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function blankState(): NotificationState {
  return {
    version: 1,
    auth: null,
    authInvalidAt: 0,
    targets: [],
    pairings: [],
    tests: [],
    confirmations: [],
    deliveries: [],
  };
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hashNotificationSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function tokenFingerprint(token: string): string {
  return hashNotificationSecret(`weixin-notification-token-v1\0${token}`);
}

function codeHash(pairingId: string, code: string, generation: string): string {
  return hashNotificationSecret(`weixin-notification-pairing-v1\0${pairingId}\0${generation}\0${code}`);
}

function parseState(value: unknown): NotificationState {
  if (!isRecord(value) || value.version !== 1) return blankState();
  const auth =
    isRecord(value.auth) &&
    typeof value.auth.generation === 'string' &&
    typeof value.auth.tokenFingerprint === 'string'
      ? {
          generation: value.auth.generation,
          tokenFingerprint: value.auth.tokenFingerprint,
          createdAt: finite(value.auth.createdAt),
        }
      : null;
  return {
    version: 1,
    auth,
    authInvalidAt: finite(value.authInvalidAt),
    targets: Array.isArray(value.targets)
      ? value.targets.flatMap((row) =>
          isRecord(row) && typeof row.targetRef === 'string' && typeof row.chatId === 'string'
            ? [
                {
                  targetRef: row.targetRef,
                  chatId: row.chatId,
                  createdAt: finite(row.createdAt),
                  lastSeenAt: finite(row.lastSeenAt),
                },
              ]
            : [],
        )
      : [],
    pairings: Array.isArray(value.pairings)
      ? value.pairings.flatMap((row) =>
          isRecord(row) &&
          typeof row.pairingId === 'string' &&
          typeof row.codeHash === 'string' &&
          finite(row.expiresAt) > 0
            ? [
                {
                  pairingId: row.pairingId,
                  codeHash: row.codeHash,
                  createdAt: finite(row.createdAt),
                  expiresAt: finite(row.expiresAt),
                  attempts: finite(row.attempts),
                  ...(typeof row.consumedAt === 'number' ? { consumedAt: row.consumedAt } : {}),
                  ...(typeof row.targetRef === 'string' ? { targetRef: row.targetRef } : {}),
                  ...(row.expired === true ? { expired: true } : {}),
                },
              ]
            : [],
        )
      : [],
    tests: Array.isArray(value.tests)
      ? value.tests.flatMap((row) =>
          isRecord(row) &&
          typeof row.testId === 'string' &&
          typeof row.requestId === 'string' &&
          typeof row.targetRef === 'string' &&
          typeof row.generation === 'string' &&
          typeof row.code === 'string' &&
          typeof row.state === 'string' &&
          ['sending', 'accepted', 'failed', 'unknown'].includes(row.state)
            ? [
                {
                  testId: row.testId,
                  requestId: row.requestId,
                  targetRef: row.targetRef,
                  generation: row.generation,
                  code: row.code,
                  createdAt: finite(row.createdAt),
                  expiresAt: finite(row.expiresAt),
                  state: row.state as TestState,
                  ...(row.superseded === true ? { superseded: true } : {}),
                  ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
                },
              ]
            : [],
        )
      : [],
    confirmations: Array.isArray(value.confirmations)
      ? value.confirmations.flatMap((row) =>
          isRecord(row) &&
          typeof row.targetRef === 'string' &&
          typeof row.generation === 'string' &&
          typeof row.testId === 'string'
            ? [
                {
                  targetRef: row.targetRef,
                  generation: row.generation,
                  testId: row.testId,
                  confirmedAt: finite(row.confirmedAt),
                },
              ]
            : [],
        )
      : [],
    deliveries: Array.isArray(value.deliveries)
      ? value.deliveries.flatMap((row) =>
          isRecord(row) &&
          typeof row.requestId === 'string' &&
          typeof row.targetRef === 'string' &&
          typeof row.generation === 'string' &&
          typeof row.state === 'string' &&
          ['sending', 'accepted', 'failed', 'unknown'].includes(row.state)
            ? [
                {
                  requestId: row.requestId,
                  targetRef: row.targetRef,
                  generation: row.generation,
                  state: row.state as DeliveryState,
                  createdAt: finite(row.createdAt),
                },
              ]
            : [],
        )
      : [],
  };
}

async function readEntry(storage: NotificationStorage): Promise<{ state: NotificationState; revision: number | null }> {
  const entry = await storage.get(NOTIFICATION_STATE_KEY);
  return { state: parseState(entry?.value), revision: entry?.revision ?? null };
}

async function mutate<T>(
  storage: NotificationStorage,
  change: (state: NotificationState) => { state: NotificationState; value: T },
): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { state, revision } = await readEntry(storage);
    const next = change(state);
    const saved = await storage.compareAndSet(NOTIFICATION_STATE_KEY, revision, next.state);
    if (saved.applied) return next.value;
  }
  throw new NotificationTargetError('state_busy', '微信通知设置正在更新，请稍后重试');
}

function rotateAuth(state: NotificationState, token: string, now: number): NotificationState {
  if (!token) return state;
  const fingerprint = tokenFingerprint(token);
  if (state.auth?.tokenFingerprint === fingerprint) return state;
  return {
    ...blankState(),
    auth: { generation: randomUUID(), tokenFingerprint: fingerprint, createdAt: now },
    // Keep recently consumed pairing commands invisible to the cat bridge
    // briefly after a token change; new codes must be generated.
    pairings: state.pairings.filter((row) => row.consumedAt !== undefined && now - row.consumedAt < PAIRING_TTL_MS),
  };
}

export function targetLabel(targetRef: string): string {
  const shortId = targetRef.slice(-4).toUpperCase();
  return `微信私聊 · ${shortId}`;
}

function targetShortId(targetRef: string): string {
  return targetRef.slice(-4).toUpperCase();
}

function contextTokensOf(sessionState: unknown): Record<string, string> {
  if (!isRecord(sessionState) || !isRecord(sessionState.contextTokens)) return {};
  return Object.fromEntries(
    Object.entries(sessionState.contextTokens).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
    ),
  );
}

function confirmCurrent(state: NotificationState, token: string): void {
  if (!state.auth || state.auth.tokenFingerprint !== tokenFingerprint(token)) {
    throw new NotificationTargetError('auth_changed', '微信登录已变化，请重新选择接收微信');
  }
  if (state.authInvalidAt) {
    throw new NotificationTargetError('needs_login', '微信登录已失效，请重新扫码');
  }
}

function findUsableTarget(
  state: NotificationState,
  sessionState: unknown,
  targetRef: string,
): NotificationTarget {
  const target = state.targets.find((row) => row.targetRef === targetRef);
  if (!target) throw new NotificationTargetError('target_missing', '接收微信已失效，请重新选择');
  if (!contextTokensOf(sessionState)[target.chatId]) {
    throw new NotificationTargetError('temporarily_unavailable', '暂时无法连接这个微信，请稍后重试');
  }
  return target;
}

export async function inspectNotificationState(input: {
  storage: NotificationStorage;
  token: string;
  sessionState: unknown;
  targetRef?: string;
  generation?: string;
  testId?: string;
  now?: number;
}): Promise<NotificationInspection> {
  const now = input.now ?? Date.now();
  const token = input.token.trim();
  let { state } = await readEntry(input.storage);
  if (token && state.auth?.tokenFingerprint !== tokenFingerprint(token)) {
    state = await mutate(input.storage, (current) => {
      const next = rotateAuth(current, token, now);
      return { state: next, value: next };
    });
  }
  const contextTokens = contextTokensOf(input.sessionState);
  const loggedIn = Boolean(token) && state.auth?.tokenFingerprint === tokenFingerprint(token) && !state.authInvalidAt;
  const targets = state.targets.map((row) => ({
    targetRef: row.targetRef,
    label: targetLabel(row.targetRef),
    shortId: targetShortId(row.targetRef),
    available: Boolean(contextTokens[row.chatId]),
  }));
  let binding: NotificationInspection['binding'] = null;
  if (input.targetRef) {
    const confirmation = state.confirmations.find(
      (row) => row.targetRef === input.targetRef && row.generation === input.generation,
    );
    if (!loggedIn) binding = { state: 'needs_login' };
    else if (state.auth?.generation !== input.generation) binding = { state: 'auth_changed' };
    else if (!state.targets.some((row) => row.targetRef === input.targetRef)) binding = { state: 'target_missing' };
    else if (!contextTokens[state.targets.find((row) => row.targetRef === input.targetRef)!.chatId]) {
      binding = { state: 'temporarily_unavailable' };
    } else if (!confirmation) binding = { state: 'not_confirmed' };
    else binding = { state: 'active' };
  }
  let test: NotificationInspection['test'] = null;
  const record = input.testId ? state.tests.find((row) => row.testId === input.testId) : undefined;
  if (record) {
    const confirmed = state.confirmations.some(
      (row) => row.testId === record.testId && row.targetRef === record.targetRef,
    );
    test = {
      state: record.superseded ? 'superseded' : now > record.expiresAt ? 'expired' : record.state,
      expiresAt: record.expiresAt,
      confirmed,
    };
  }
  return {
    loggedIn,
    authInvalid: state.authInvalidAt > 0,
    generation: state.auth?.generation ?? null,
    targets,
    binding,
    test,
  };
}

export async function startNotificationPairing(input: {
  storage: NotificationStorage;
  token: string;
  now?: number;
}): Promise<{ pairingId: string; code: string; expiresAt: number }> {
  const token = input.token.trim();
  if (!token) throw new NotificationTargetError('needs_login', '请先用微信扫码登录');
  const now = input.now ?? Date.now();
  const pairingId = randomUUID();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const expiresAt = now + PAIRING_TTL_MS;
  await mutate(input.storage, (current) => {
    const state = rotateAuth(current, token, now);
    if (!state.auth) throw new NotificationTargetError('needs_login', '请先用微信扫码登录');
    if (state.authInvalidAt) throw new NotificationTargetError('needs_login', '微信登录已失效，请重新扫码');
    const record: PairingRecord = {
      pairingId,
      codeHash: codeHash(pairingId, code, state.auth.generation),
      createdAt: now,
      expiresAt,
      attempts: 0,
    };
    return { state: { ...state, pairings: [record], tests: state.tests.map(row => ({ ...row, superseded: true })) }, value: undefined };
  });
  return { pairingId, code, expiresAt };
}

export async function pollNotificationPairing(input: {
  storage: NotificationStorage;
  token: string;
  pairingId: string;
  now?: number;
}): Promise<{
  state: 'waiting' | 'paired' | 'expired' | 'failed';
  targetRef?: string;
  attemptsRemaining?: number;
  reason?: 'unavailable' | 'too_many_attempts' | 'expired';
}> {
  const now = input.now ?? Date.now();
  const { state } = await readEntry(input.storage);
  const pairing = state.pairings.find((row) => row.pairingId === input.pairingId);
  if (!pairing || state.authInvalidAt || !state.auth || state.auth.tokenFingerprint !== tokenFingerprint(input.token.trim())) {
    return { state: 'expired', reason: 'unavailable', attemptsRemaining: 0 };
  }
  if (pairing.consumedAt !== undefined) {
    return pairing.targetRef && state.targets.some((row) => row.targetRef === pairing.targetRef)
      ? { state: 'paired', targetRef: pairing.targetRef }
      : { state: 'failed' };
  }
  const attemptsRemaining = Math.max(0, PAIRING_MAX_ATTEMPTS - pairing.attempts);
  if (pairing.expired || pairing.attempts >= PAIRING_MAX_ATTEMPTS) {
    return { state: 'expired', reason: 'too_many_attempts', attemptsRemaining: 0 };
  }
  if (now > pairing.expiresAt) {
    return { state: 'expired', reason: 'expired', attemptsRemaining };
  }
  return { state: 'waiting', attemptsRemaining };
}

/**
 * Called before a provider message enters the cat conversation. Only the
 * connector's short-lived pairing command is consumed; ordinary messages pass
 * through. Group messages are never eligible to become a reminder target.
 */
export async function consumeNotificationPairing(input: {
  storage: NotificationStorage;
  token: string;
  text: string;
  chatId: string;
  groupId?: string;
  now?: number;
}): Promise<{ consumed: boolean; paired?: boolean }> {
  const match = /^绑定(?:\s|[:：])*(\d{0,12})\s*$/.exec(input.text.trim());
  if (!match) return { consumed: false };
  if (input.groupId || !input.token.trim() || !input.chatId) return { consumed: true };
  const now = input.now ?? Date.now();
  const token = input.token.trim();
  const digits = match[1]?.length === 6 ? match[1] : '';
  try {
    return await mutate<{ consumed: boolean; paired?: boolean }>(input.storage, (current) => {
      const state = current;
      if (!state.auth || state.authInvalidAt || state.auth.tokenFingerprint !== tokenFingerprint(token)) {
        return { state, value: { consumed: true } };
      }
      const pairing = [...state.pairings]
        .reverse()
        .find((row) => row.consumedAt === undefined && row.expiresAt > now && row.attempts < PAIRING_MAX_ATTEMPTS);
      if (!pairing) return { state, value: { consumed: true } };
      if (!digits || codeHash(pairing.pairingId, digits, state.auth.generation) !== pairing.codeHash) {
        const nextPairings = state.pairings.map((row) =>
          row.pairingId === pairing.pairingId
            ? { ...row, attempts: row.attempts + 1, ...(row.attempts + 1 >= PAIRING_MAX_ATTEMPTS ? { expired: true } : {}) }
            : row,
        );
        return { state: { ...state, pairings: nextPairings }, value: { consumed: true } };
      }
      const existing = state.targets.find((row) => row.chatId === input.chatId);
      const target: NotificationTarget = existing ?? {
        targetRef: `wt_${randomBytes(10).toString('base64url')}`,
        chatId: input.chatId,
        createdAt: now,
        lastSeenAt: now,
      };
      return {
        state: {
          ...state,
          targets: existing
            ? state.targets.map((row) => (row.chatId === input.chatId ? { ...row, lastSeenAt: now } : row))
            : [...state.targets, target].slice(-MAX_TARGETS),
          pairings: state.pairings.map((row) =>
            row.pairingId === pairing.pairingId
              ? { ...row, consumedAt: now, targetRef: target.targetRef }
              : row,
          ),
        },
        value: { consumed: true, paired: true },
      };
    });
  } catch (error) {
    if (error instanceof NotificationTargetError) throw error;
    // Never let a pairing command (which may include a short code) become a
    // cat message merely because connector storage was unavailable.
    return { consumed: true };
  }
}

export function validateRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(value)) {
    throw new NotificationTargetError('invalid_request', '缺少有效的请求标识');
  }
  return value;
}

export async function beginNotificationTest(input: {
  storage: NotificationStorage;
  token: string;
  sessionState: unknown;
  targetRef: string;
  generation: string;
  requestId: string;
  now?: number;
}): Promise<{
  testId: string;
  code: string;
  expiresAt: number;
  isNew: boolean;
  state: TestState;
  chatId?: string;
}> {
  const now = input.now ?? Date.now();
  const requestId = validateRequestId(input.requestId);
  const token = input.token.trim();
  return mutate<{
    testId: string;
    code: string;
    expiresAt: number;
    isNew: boolean;
    state: TestState;
    chatId?: string;
  }>(input.storage, (current) => {
    const state = rotateAuth(current, token, now);
    confirmCurrent(state, token);
    if (state.auth?.generation !== input.generation) {
      throw new NotificationTargetError('auth_changed', '微信登录已变化，请重新选择接收微信');
    }
    const target = findUsableTarget(state, input.sessionState, input.targetRef);
    const duplicate = state.tests.find((row) => row.requestId === requestId);
    if (duplicate) {
      if (duplicate.targetRef !== input.targetRef || duplicate.superseded || now >= duplicate.expiresAt) {
        throw new NotificationTargetError('test_invalid', '测试已失效，请重新发送测试提醒');
      }
      let nextState = state;
      let nextStatus = duplicate.state;
      if (duplicate.state === 'sending' && now - duplicate.createdAt > STALE_SENDING_MS) {
        nextStatus = 'unknown';
        nextState = {
          ...state,
          tests: state.tests.map((row) =>
            row.testId === duplicate.testId
              ? { ...row, state: 'unknown' as TestState, reason: 'send_receipt_missing' }
              : row,
          ),
        };
      }
      return {
        state: nextState,
        value: {
          testId: duplicate.testId,
          code: duplicate.code,
          expiresAt: duplicate.expiresAt,
          isNew: false,
          state: nextStatus,
        },
      };
    }
    const nowState = state.tests.map((row) => ({ ...row, superseded: true }));
    const record: TestRecord = {
      testId: randomUUID(),
      requestId,
      targetRef: input.targetRef,
      generation: input.generation,
      code: String(randomInt(0, 10_000)).padStart(4, '0'),
      createdAt: now,
      expiresAt: now + TEST_TTL_MS,
      state: 'sending',
    };
    return {
      state: { ...state, tests: [...nowState, record].slice(-MAX_TESTS) },
      value: {
        testId: record.testId,
        code: record.code,
        expiresAt: record.expiresAt,
        isNew: true,
        state: 'sending',
        chatId: target.chatId,
      },
    };
  });
}

export async function finishNotificationTest(input: {
  storage: NotificationStorage;
  generation: string;
  testId: string;
  state: Exclude<TestState, 'sending'>;
  reason?: string;
  staleSession?: boolean;
  now?: number;
}): Promise<void> {
  await mutate(input.storage, (current) => {
    const pending = current.tests.some(
      (row) => row.testId === input.testId && !row.superseded && row.state === 'sending',
    );
    if (!pending) return { state: current, value: undefined };
    const sameAuthorization = current.auth?.generation === input.generation;
    return {
      state: {
        ...current,
        // A late response may settle its own record after a rebind rotated the
        // generation, but it must never invalidate the newly active login.
        ...(sameAuthorization && input.staleSession
          ? { authInvalidAt: current.authInvalidAt || (input.now ?? Date.now()) }
          : {}),
        tests: current.tests.map((row) =>
          row.testId === input.testId && row.state === 'sending'
            ? { ...row, state: input.state, ...(input.reason ? { reason: input.reason } : {}) }
            : row,
        ),
      },
      value: undefined,
    };
  });
}

export async function confirmNotificationTest(input: {
  storage: NotificationStorage;
  token: string;
  sessionState: unknown;
  testId: string;
  targetRef: string;
  generation: string;
  now?: number;
}): Promise<{ generation: string }> {
  const now = input.now ?? Date.now();
  const token = input.token.trim();
  return mutate<{ generation: string }>(input.storage, (current) => {
    const state = rotateAuth(current, token, now);
    confirmCurrent(state, token);
    if (state.auth?.generation !== input.generation) {
      throw new NotificationTargetError('auth_changed', '微信登录已变化，请重新测试');
    }
    findUsableTarget(state, input.sessionState, input.targetRef);
    const record = state.tests.find(
      (row) =>
        row.testId === input.testId &&
        row.targetRef === input.targetRef &&
        row.generation === input.generation,
    );
    // A missing transport receipt is not proof of failure. The user may have
    // seen the message (and its one-time code), so an explicit "I received it"
    // can confirm an unknown attempt. A known failure still cannot confirm.
    if (!record || record.superseded || (record.state !== 'accepted' && record.state !== 'unknown')) {
      throw new NotificationTargetError('test_invalid', '测试已失效，请重新发送测试提醒');
    }
    if (now > record.expiresAt) {
      throw new NotificationTargetError('test_expired', '测试已过期，请重新发送测试提醒');
    }
    const nextGeneration = randomUUID();
    return {
      state: {
        ...state,
        // A connector login has one active reminder recipient. Confirming a
        // new private chat revokes every older confirmation and advances the
        // authorization generation, so delayed work for A cannot become valid
        // again after an A -> B -> A switch.
        auth: { ...state.auth!, generation: nextGeneration },
        confirmations: [{
          targetRef: input.targetRef,
          generation: nextGeneration,
          testId: input.testId,
          confirmedAt: now,
        }],
      },
      value: { generation: nextGeneration },
    };
  });
}

export async function beginNotificationDelivery(input: {
  storage: NotificationStorage;
  token: string;
  sessionState: unknown;
  targetRef: string;
  generation: string;
  requestId: string;
  now?: number;
}): Promise<{
  isNew: boolean;
  state: DeliveryState;
  chatId?: string;
}> {
  const now = input.now ?? Date.now();
  const requestId = validateRequestId(input.requestId);
  const token = input.token.trim();
  return mutate<{ isNew: boolean; state: DeliveryState; chatId?: string }>(input.storage, (current) => {
    const state = rotateAuth(current, token, now);
    confirmCurrent(state, token);
    if (state.auth?.generation !== input.generation) {
      throw new NotificationTargetError('auth_changed', '微信登录已变化，请重新确认接收微信');
    }
    const existing = state.deliveries.find((row) => row.requestId === requestId);
    if (existing) {
      if (existing.targetRef !== input.targetRef || existing.generation !== input.generation) {
        throw new NotificationTargetError('request_conflict', '请求标识与接收对象不一致');
      }
      let nextState = state;
      let nextStatus = existing.state;
      if (existing.state === 'sending' && now - existing.createdAt > STALE_SENDING_MS) {
        nextStatus = 'unknown';
        nextState = {
          ...state,
          deliveries: state.deliveries.map((row) =>
            row.requestId === requestId && row.generation === input.generation
              ? { ...row, state: 'unknown' as DeliveryState }
              : row,
          ),
        };
      }
      return { state: nextState, value: { isNew: false, state: nextStatus } };
    }
    const target = findUsableTarget(state, input.sessionState, input.targetRef);
    if (
      !state.confirmations.some(
        (row) => row.targetRef === input.targetRef && row.generation === input.generation,
      )
    ) {
      throw new NotificationTargetError('not_confirmed', '接收微信尚未通过测试确认');
    }
    return {
      state: {
        ...state,
        deliveries: [
          ...state.deliveries,
          {
            requestId,
            targetRef: input.targetRef,
            generation: input.generation,
            state: 'sending' as DeliveryState,
            createdAt: now,
          },
        ].slice(-MAX_DELIVERIES),
      },
      value: { isNew: true, state: 'sending', chatId: target.chatId },
    };
  });
}

export async function finishNotificationDelivery(input: {
  storage: NotificationStorage;
  generation: string;
  requestId: string;
  state: Exclude<DeliveryState, 'sending'>;
  staleSession?: boolean;
  now?: number;
}): Promise<void> {
  await mutate(input.storage, (current) => {
    const pending = current.deliveries.some(
      (row) =>
        row.requestId === input.requestId &&
        row.generation === input.generation &&
        row.state === 'sending',
    );
    if (!pending) return { state: current, value: undefined };
    const sameAuthorization = current.auth?.generation === input.generation;
    return {
      state: {
        ...current,
        ...(sameAuthorization && input.staleSession
          ? { authInvalidAt: current.authInvalidAt || (input.now ?? Date.now()) }
          : {}),
        deliveries: current.deliveries.map((row) =>
          row.requestId === input.requestId && row.generation === input.generation && row.state === 'sending'
            ? { ...row, state: input.state }
            : row,
        ),
      },
      value: undefined,
    };
  });
}

/** Clear notification authorization when the connector explicitly disconnects. */
export async function clearNotificationState(storage: NotificationStorage): Promise<void> {
  await mutate(storage, () => ({ state: blankState(), value: undefined }));
}

/**
 * A completed QR login is an explicit new authorization. Clear a prior
 * stale-session marker even when the provider returns the same token value.
 */
export async function acknowledgeNotificationLogin(input: {
  storage: NotificationStorage;
  token: string;
  now?: number;
}): Promise<void> {
  const token = input.token.trim();
  if (!token) return;
  await mutate(input.storage, (current) => {
    return {
      // Only acknowledge the token that is already the current authorization.
      // If the Host later saves a different token, the next inspection rotates
      // to it. Rotating here would invalidate the old recipient even if the
      // Host's credential write were to fail.
      state:
        current.auth &&
        current.auth.tokenFingerprint === tokenFingerprint(token) &&
        current.authInvalidAt
          ? { ...current, authInvalidAt: 0 }
          : current,
      value: undefined,
    };
  });
}

/** Record that the provider rejected the active login while polling. */
export async function markNotificationLoginInvalid(input: {
  storage: NotificationStorage;
  token: string;
  now?: number;
}): Promise<void> {
  const now = input.now ?? Date.now();
  await mutate(input.storage, (current) => ({
    state: current.auth?.tokenFingerprint === tokenFingerprint(input.token) && !current.authInvalidAt
      ? { ...current, authInvalidAt: now } : current,
    value: undefined,
  }));
}

export function authFingerprintForTest(token: string): string {
  return tokenFingerprint(token);
}
