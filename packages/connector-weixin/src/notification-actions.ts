import { createHash } from 'node:crypto';
import type { ConnectorLogger } from './types.js';
import {
  NotificationTargetError,
  acknowledgeNotificationLogin,
  beginNotificationDelivery,
  beginNotificationTest,
  clearNotificationState,
  confirmNotificationTest,
  consumeNotificationPairing,
  finishNotificationDelivery,
  finishNotificationTest,
  inspectNotificationState,
  markNotificationLoginInvalid,
  pollNotificationPairing,
  startNotificationPairing,
  targetLabel,
  validateRequestId,
  type NotificationStorage,
} from './notification-targets.js';
import { WeixinAdapter, type WeixinSessionState } from './WeixinAdapter.js';

export interface NotificationActionHost {
  readonly secrets: { get(key: string): Promise<string | undefined> };
  readonly storage: {
    get(key: string): Promise<{ value: unknown; revision: number } | undefined>;
    compareAndSet(key: string, expectedRevision: number | null, value: unknown): Promise<{ applied: boolean; revision?: number }>;
  };
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Readonly<Record<string, unknown>>): void;
}

const silentLogger: ConnectorLogger = { debug() {}, info() {}, warn() {}, error() {} };
const SESSION_KEY = 'provider-session';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The Host invokes a declared operation action with the action invocation
 * envelope (`{ input, operationState? }`). Unit callers may pass the input
 * object directly. Accept only those two explicit shapes.
 */
function actionInput(params: unknown): Record<string, unknown> {
  if (isRecord(params) && isRecord(params.input)) return params.input;
  return isRecord(params) ? params : {};
}

function asStorage(host: NotificationActionHost): NotificationStorage {
  return host.storage as unknown as NotificationStorage;
}

async function readContext(host: NotificationActionHost): Promise<{
  token: string;
  sessionState: unknown;
}> {
  const [value, session] = await Promise.all([
    host.secrets.get('botToken'),
    host.storage.get(SESSION_KEY),
  ]);
  return {
    token: typeof value === 'string' ? value.trim() : '',
    sessionState: session?.value,
  };
}

function success(text: string, result: Record<string, unknown>) {
  return { render: 'text', data: { text, result } };
}

function publicError(error: unknown): NotificationTargetError {
  if (error instanceof NotificationTargetError) return error;
  return new NotificationTargetError('internal', '微信提醒操作没有完成，请稍后重试');
}

function clientIdFrom(requestId: string): string {
  return `cat-cafe-uu-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`;
}

async function withAdapter<T>(
  token: string,
  sessionState: unknown,
  run: (adapter: WeixinAdapter) => Promise<T>,
): Promise<T> {
  const snapshot =
    isRecord(sessionState) && isRecord(sessionState.contextTokens)
      ? (sessionState as unknown as WeixinSessionState)
      : { contextTokens: {} };
  const store = {
    async load() {
      return snapshot;
    },
    async save() {},
    async clear() {},
  };
  // No-op logger: this one-shot path must not log raw chat ids, context
  // tokens, provider responses or message text.
  const adapter = new WeixinAdapter(token, silentLogger, store);
  await adapter.restoreSessionState();
  return run(adapter);
}

function outcomeFields(outcome: Awaited<ReturnType<WeixinAdapter['sendTargetedOnce']>>): {
  state: 'accepted' | 'failed' | 'unknown';
  staleSession: boolean;
  reason?: string;
} {
  if (outcome.outcome === 'accepted') return { state: 'accepted', staleSession: false };
  return {
    state: outcome.outcome,
    staleSession: outcome.outcome === 'failed' && outcome.staleSession,
    ...(outcome.outcome === 'unknown' && outcome.reason ? { reason: outcome.reason } : {}),
  };
}

export function createWeixinNotificationActions(host: NotificationActionHost) {
  const storage = asStorage(host);
  return {
    'weixin.notification-inspect': async (params: unknown) => {
      try {
        const input = actionInput(params);
        const context = await readContext(host);
        const inspected = await inspectNotificationState({
          storage,
          token: context.token,
          sessionState: context.sessionState,
          ...(typeof input.targetRef === 'string' ? { targetRef: input.targetRef } : {}),
          ...(typeof input.generation === 'string' ? { generation: input.generation } : {}),
          ...(typeof input.testId === 'string' ? { testId: input.testId } : {}),
        });
        return success(
          inspected.loggedIn ? '微信提醒状态已检查' : '微信登录不可用，请重新扫码',
          inspected as unknown as Record<string, unknown>,
        );
      } catch (error) {
        throw publicError(error);
      }
    },

    'weixin.notification-pair-start': async () => {
      try {
        const context = await readContext(host);
        const pairing = await startNotificationPairing({ storage, token: context.token });
        return success(
          `请在用于接收提醒的微信私聊中发送：绑定 ${pairing.code}（5 分钟内有效）`,
          { ...pairing, code: pairing.code },
        );
      } catch (error) {
        throw publicError(error);
      }
    },

    'weixin.notification-poll-pairing': async (params: unknown) => {
      try {
        const input = actionInput(params);
        const pairingId = typeof input.pairingId === 'string' ? input.pairingId : '';
        const context = await readContext(host);
        const result = await pollNotificationPairing({ storage, token: context.token, pairingId });
        const label = result.targetRef ? targetLabel(result.targetRef) : '';
        const text =
          result.state === 'paired'
            ? `已找到微信：${label}`
            : result.state === 'waiting'
              ? '正在等待微信发送绑定口令…'
              : '配对已过期，请重新获取口令';
        return success(text, {
          ...result,
          ...(result.targetRef ? { label } : {}),
          ...(context.token ? {} : { state: 'failed', reason: 'needs_login' }),
        });
      } catch (error) {
        throw publicError(error);
      }
    },

    'weixin.notification-test': async (params: unknown) => {
      try {
        const input = actionInput(params);
        const targetRef = typeof input.targetRef === 'string' ? input.targetRef : '';
        const generation = typeof input.generation === 'string' ? input.generation : '';
        const requestId = validateRequestId(input.requestId);
        const context = await readContext(host);
        const began = await beginNotificationTest({
          storage,
          token: context.token,
          sessionState: context.sessionState,
          targetRef,
          generation,
          requestId,
        });
        let state = began.state;
        let staleSession = false;
        let outcomeReason = '';
        let settled = !began.isNew;
        try {
          if (began.isNew) {
            const text = `【UU 远程】这是一条测试提醒。\n请回到 Clowder 确认是否收到。\n核对码：${began.code}`;
            const chatId = began.chatId;
            if (!chatId) throw new NotificationTargetError('target_missing', '接收微信已失效，请重新选择');
            const outcome = await withAdapter(context.token, context.sessionState, (adapter) =>
              adapter.sendTargetedOnce(chatId, text, clientIdFrom(requestId)),
            );
            const fields = outcomeFields(outcome);
            state = fields.state;
            staleSession = fields.staleSession;
            outcomeReason = fields.reason || '';
            await finishNotificationTest({
              storage,
              generation,
              testId: began.testId,
              state,
              ...(outcome.outcome === 'failed' ? { reason: outcome.reason } : {}),
              ...(outcome.outcome === 'unknown' ? { reason: outcome.reason } : {}),
              staleSession,
            });
            settled = true;
          }
          return success(
            state === 'accepted'
              ? '测试提醒已提交给微信。请在微信里核对，是否收到这条消息。'
              : state === 'unknown'
                ? '暂时无法确认测试是否已送达，请检查微信，或稍后重新发送。'
                : state === 'failed'
                  ? '测试提醒没有发出，请检查微信连接后重试。'
                  : '测试提醒正在发送，请稍候。',
            {
              testId: began.testId,
              code: String(began.code),
              expiresAt: began.expiresAt,
              targetRef,
              generation,
              state,
              ...(staleSession ? { reason: 'needs_login' } : {}),
              ...(!staleSession && outcomeReason ? { reason: outcomeReason } : {}),
            },
          );
        } catch (error) {
          if (!settled) {
            await finishNotificationTest({
              storage,
              generation,
              testId: began.testId,
              state: 'unknown',
              reason: 'send_exception',
            }).catch(() => {});
          }
          throw error;
        }
      } catch (error) {
        throw publicError(error);
      }
    },

    'weixin.notification-confirm': async (params: unknown) => {
      try {
        const input = actionInput(params);
        const targetRef = typeof input.targetRef === 'string' ? input.targetRef : '';
        const generation = typeof input.generation === 'string' ? input.generation : '';
        const testId = typeof input.testId === 'string' ? input.testId : '';
        const context = await readContext(host);
        const confirmed = await confirmNotificationTest({
          storage,
          token: context.token,
          sessionState: context.sessionState,
          testId,
          targetRef,
          generation,
        });
        return success('测试已确认，可以把提醒发到这个微信了', {
          targetRef,
          generation: confirmed.generation,
          label: targetLabel(targetRef),
          state: 'active',
        });
      } catch (error) {
        throw publicError(error);
      }
    },

    'weixin.notification-send': async (params: unknown) => {
      try {
        const input = actionInput(params);
        const targetRef = typeof input.targetRef === 'string' ? input.targetRef : '';
        const generation = typeof input.generation === 'string' ? input.generation : '';
        const requestId = validateRequestId(input.requestId);
        const text = typeof input.text === 'string' ? input.text.trim() : '';
        if (!text || text.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
          throw new NotificationTargetError('invalid_text', '提醒内容无效');
        }
        const context = await readContext(host);
        const began = await beginNotificationDelivery({
          storage,
          token: context.token,
          sessionState: context.sessionState,
          targetRef,
          generation,
          requestId,
        });
        if (!began.isNew) {
          return success('已处理这条提醒请求', { state: began.state });
        }
        let settled = false;
        try {
          const chatId = began.chatId;
          if (!chatId) throw new NotificationTargetError('target_missing', '接收微信已失效，请重新选择');
          const outcome = await withAdapter(context.token, context.sessionState, (adapter) =>
            adapter.sendTargetedOnce(chatId, text, clientIdFrom(requestId)),
          );
          const fields = outcomeFields(outcome);
          await finishNotificationDelivery({
            storage,
            generation,
            requestId,
            state: fields.state,
            staleSession: fields.staleSession,
          });
          settled = true;
          return success(
            fields.state === 'accepted' ? '提醒已提交给微信' : fields.state === 'unknown' ? '暂时无法确认是否送达' : '提醒没有发出',
            {
              state: fields.state,
              ...(fields.staleSession ? { reason: 'needs_login' } : {}),
              ...(!fields.staleSession && fields.reason ? { reason: fields.reason } : {}),
            },
          );
        } catch (error) {
          if (!settled) {
            await finishNotificationDelivery({
              storage,
              generation,
              requestId,
              state: 'unknown',
            }).catch(() => {});
          }
          throw error;
        }
      } catch (error) {
        throw publicError(error);
      }
    },
  };
}

/**
 * Connector-side interception shared by the inbound bridge. Returns true only
 * when the message was a short-lived pairing command and must not wake a cat.
 */
export async function consumeNotificationPairingForHost(
  host: NotificationActionHost,
  message: { chatId: string; text: string; groupId?: string },
): Promise<{ consumed: boolean; paired?: boolean }> {
  try {
    const { token } = await readContext(host);
    return await consumeNotificationPairing({
      storage: asStorage(host),
      token,
      chatId: message.chatId,
      text: message.text,
      ...(message.groupId ? { groupId: message.groupId } : {}),
    });
  } catch (error) {
    host.log('warn', 'Weixin reminder pairing interception failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    // If this looked like a reserved pairing command, fail closed rather than
    // handing a possible short code to the ordinary cat conversation.
    return {
      consumed:
        error instanceof NotificationTargetError ||
        /^绑定(?:\s|[:：])*\d{0,12}\s*$/.test(message.text.trim()),
    };
  }
}

export async function clearNotificationAuthorization(host: NotificationActionHost): Promise<void> {
  try {
    await clearNotificationState(asStorage(host));
  } catch (error) {
    // Disconnect must still clear the provider credentials even if the
    // reminder ledger is contended. A later login rotates the authorization
    // generation and discards the old ledger anyway.
    host.log('warn', 'Weixin reminder authorization could not be cleared on disconnect', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export async function acknowledgeNotificationLoginForHost(
  host: NotificationActionHost,
  token: string,
): Promise<void> {
  try {
    await acknowledgeNotificationLogin({ storage: asStorage(host), token });
  } catch (error) {
    host.log('warn', 'Weixin reminder login acknowledgement could not be recorded', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export async function markNotificationLoginInvalidForHost(host: NotificationActionHost, token: string): Promise<void> {
  await markNotificationLoginInvalid({ storage: asStorage(host), token });
}

export function notificationErrorResult(error: unknown): { code: string; message: string } {
  const safe = publicError(error);
  return { code: safe.code, message: safe.message };
}
