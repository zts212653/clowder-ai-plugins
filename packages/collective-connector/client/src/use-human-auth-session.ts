import { collectiveIdSchema } from '@collective/contracts';
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  type ClientReadPolicy,
  CollectiveClientRequestError,
  collectiveClientErrorMessage,
  fetchClientJson,
} from './client-request.js';
import type { ClientSnapshot, CollectiveMe, HumanAuthBeginResult, InvitationCredentials, PasscodeCredentials, SessionResult } from './client-types.js';
import { closeCollectiveScope, currentCollectiveScope, missingMembershipScope } from './collective-scope-recovery.js';
import { pluginHostFrame } from './plugin-frame-bridge.js';
import { finishAuthCompletion, initializeHumanSession, selectedCollective } from './human-auth-boot.js';
import {
  entryModeFromHash,
  HUMAN_AUTH_WINDOW_NAME,
  humanAuthErrorMessage,
  phaseForHuman,
  trustedHumanAuthResult,
} from './human-auth-flow.js';
import { useProviderSetup } from './use-provider-setup.js';

export const SESSION_KEY = 'collective-session';

type EntryMode = ReturnType<typeof entryModeFromHash>;

function resolveHumanAuthIntent(phase: ClientSnapshot['phase'], invitationMode: EntryMode) {
  if (phase === 'bind-identity') return { intent: 'bind' as const };
  if (invitationMode !== 'invite') return { intent: 'login' as const };
  const inviteToken = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (!inviteToken) throw new Error('这个邀请链接不完整');
  return { intent: 'accept_invite' as const, inviteToken };
}

export function useHumanAuthSession(snapshot: ClientSnapshot, setSnapshot: Dispatch<SetStateAction<ClientSnapshot>>) {
  const token = useRef<string | null>(null);
  const authWindow = useRef<Window | null>(null);
  const sessionGeneration = useRef(0);
  const managedInvite = useRef(false);

  const clearInvitationToken = useCallback(async () => {
    const key = `${SESSION_KEY}:${location.origin}`;
    if (window.parent === window) localStorage.removeItem(key);
    else await pluginHostFrame()?.request('v1/session', 'DELETE', { serviceOrigin: location.origin });
  }, []);

  // One browser-service request per instance; share the lane across effect replays and refreshes.
  const requestTail = useRef<Promise<void>>(Promise.resolve());
  const binaryRequest = useCallback(async (path: string, init?: RequestInit) => {
    if (!path.startsWith('/api/') || path.startsWith('//')) throw new Error('Invalid Service path');
    const credential = token.current;
    const generation = sessionGeneration.current;
    if (!credential) throw new CollectiveClientRequestError(401, '请先登录');
    const response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      headers: {
        ...init?.headers,
        authorization: `Bearer ${credential}`,
        'x-collective-message-content': '2',
      },
    });
    if (credential !== token.current || generation !== sessionGeneration.current) {
      await response.body?.cancel();
      throw new Error('身份已变化');
    }
    if (!response.ok) {
      const result = (await response.json()) as { error?: { code?: string; message?: string } };
      throw new CollectiveClientRequestError(
        response.status,
        result.error?.message ?? `请求失败（${response.status}）`,
        result.error?.code,
      );
    }
    return response;
  }, []);
  const request = useCallback(
    <Result>(path: string, init?: RequestInit, policy?: ClientReadPolicy): Promise<Result> => {
      const generation = sessionGeneration.current;
      const options: RequestInit = {
        ...init,
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-collective-message-content': '2',
          ...(token.current ? { authorization: `Bearer ${token.current}` } : {}),
          ...init?.headers,
        },
      };
      const result = requestTail.current.then(async () => {
        options.signal?.throwIfAborted();
        if (generation !== sessionGeneration.current) throw new Error('身份已变化');
        const { response, payload } = await fetchClientJson<Result>(path, options, policy);
        if (generation !== sessionGeneration.current) throw new Error('身份已变化');
        if (!response.ok) {
          throw new CollectiveClientRequestError(
            response.status,
            payload.error?.message ?? `请求失败（${response.status}）`,
            payload.error?.code,
          );
        }
        return payload;
      });
      // Settle the lane after either outcome, without retrying or hiding this request's failure.
      requestTail.current = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    [],
  );

  const loadMe = useCallback(async () => {
    const credential = token.current;
    try {
      return await request<CollectiveMe>('/api/me');
    } catch (error) {
      if (error instanceof CollectiveClientRequestError && error.status === 401 && credential === token.current) {
        ++sessionGeneration.current;
        token.current = null;
        sessionStorage.removeItem(`${SESSION_KEY}:${location.origin}`);
        if (managedInvite.current) await clearInvitationToken().catch(() => undefined);
        setSnapshot((current) => {
          const scope = currentCollectiveScope(current);
          const closed = scope ? closeCollectiveScope(current, scope, 'session_expired') : current;
          return {
            ...closed,
            phase: 'entry',
            inviteUnavailable: false,
            me: undefined,
            collective: undefined,
            events: [],
            channels: undefined,
            collaboration: undefined,
            participants: undefined,
            members: undefined,
          };
        });
      }
      throw error;
    }
  }, [clearInvitationToken, request, setSnapshot]);

  const enterSession = useCallback(
    async (sessionToken: string, collectiveId?: string, keepTransient = true) => {
      ++sessionGeneration.current;
      token.current = sessionToken;
      if (keepTransient) sessionStorage.setItem(`${SESSION_KEY}:${location.origin}`, sessionToken);
      else sessionStorage.removeItem(`${SESSION_KEY}:${location.origin}`);
      const cleanUrl = new URL(location.href);
      cleanUrl.searchParams.delete('authCompleted');
      cleanUrl.searchParams.delete('authError');
      const parsedTarget = collectiveId !== undefined ? collectiveIdSchema.safeParse(collectiveId) : undefined;
      if (parsedTarget?.success) {
        cleanUrl.searchParams.set('collectiveId', parsedTarget.data);
        if (cleanUrl.searchParams.get('view') === 'v1') {
          cleanUrl.searchParams.delete('channelId');
        } else {
          cleanUrl.searchParams.set('channelId', 'general');
          cleanUrl.searchParams.delete('view');
        }
      }
      cleanUrl.hash = '';
      // The completion credential is one-time. Clear the callback before the profile read, while
      // retaining the target so a reload can resume after an offline/temporary failure.
      history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search);
      const me = await loadMe();
      if (collectiveId !== undefined) {
        if (!parsedTarget?.success || !me.collectives.some((item) => item.collectiveId === parsedTarget.data)) {
          ++sessionGeneration.current;
          token.current = null;
          sessionStorage.removeItem(`${SESSION_KEY}:${location.origin}`);
          cleanUrl.searchParams.delete('collectiveId');
          cleanUrl.searchParams.delete('channelId');
          history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search);
          setSnapshot((current) => ({
            ...current,
            phase: 'entry',
            me: undefined,
            collective: undefined,
            restrictedScope: undefined,
            events: [],
            channels: undefined,
            participants: undefined,
            members: undefined,
            collaboration: undefined,
            error: '邀请的共同体暂时不可用，请联系邀请人。',
          }));
          return;
        }
      }
      setSnapshot((current) => ({
        ...current,
        phase: phaseForHuman(me),
        me,
        collective: selectedCollective(me),
        restrictedScope: current.meta ? missingMembershipScope(current.meta.serviceInstanceId, me) : undefined,
        events: [],
        channels: undefined,
        collaboration: undefined,
        participants: undefined,
        members: undefined,
        error: undefined,
      }));
    },
    [loadMe, setSnapshot],
  );

  const invitationMode = useMemo(() => entryModeFromHash(location.hash), []);

  const restoreSavedSession = useCallback(async (inviteEnabled: boolean) => {
    const key = `${SESSION_KEY}:${location.origin}`;
    token.current = inviteEnabled && window.parent !== window ? null : sessionStorage.getItem(key);
    managedInvite.current = inviteEnabled;
    if (inviteEnabled) {
      const frame = pluginHostFrame();
      if (frame) {
        try {
          const result = await frame.request('v1/session');
          if (result && typeof result === 'object' && 'serviceOrigin' in result && result.serviceOrigin === location.origin &&
              'sessionToken' in result && typeof result.sessionToken === 'string') token.current = result.sessionToken;
        } catch {
          // The Service already responded. An unavailable local credential only means a signed-out page.
          return undefined;
        }
      } else if (window.parent === window) {
        token.current = localStorage.getItem(key) ?? token.current;
      }
    }
    if (!token.current) return undefined;
    try {
      return await loadMe();
    } catch (error) {
      if (!(error instanceof CollectiveClientRequestError) || error.status !== 401) throw error;
      return undefined;
    }
  }, [loadMe]);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        await initializeHumanSession({
          request,
          enterSession,
          restoreSavedSession,
          invitationMode,
          setSnapshot,
          isCancelled: () => cancelled,
        });
      } catch (error) {
        if (!cancelled) {
          setSnapshot((current) => ({
            ...current,
            phase: 'unavailable',
            connection: 'offline',
            error: collectiveClientErrorMessage(error),
          }));
        }
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [enterSession, invitationMode, request, restoreSavedSession, setSnapshot]);

  useEffect(() => {
    const onAuthCompletion = async (event: MessageEvent<unknown>) => {
      const result = trustedHumanAuthResult(event, location.origin, authWindow.current);
      if (!result) return;
      const completedWindow = authWindow.current;
      authWindow.current = null;
      if (result.type === 'collective:human-auth-error') {
        setSnapshot((current) => ({
          ...current,
          error: humanAuthErrorMessage(result.errorCode),
          inviteUnavailable: result.errorCode === 'invitation_invalid' || result.errorCode === 'invitation_expired',
        }));
        completedWindow?.close();
        return;
      }
      try {
        await enterSession(result.sessionToken, result.collectiveId);
        completedWindow?.close();
      } catch (error) {
        setSnapshot((current) => ({ ...current, error: collectiveClientErrorMessage(error) }));
      }
    };
    window.addEventListener('message', onAuthCompletion);
    return () => window.removeEventListener('message', onAuthCompletion);
  }, [enterSession, setSnapshot]);

  const configureProvider = useProviderSetup({ providers: snapshot.providers, request, setSnapshot });

  const bootstrap = useCallback(
    async (displayName: string) => {
      const secret = new URLSearchParams(location.hash.slice(1)).get('bootstrap');
      if (!secret) throw new Error('这个一次性初始化链接不完整');
      const result = await request<SessionResult>('/api/bootstrap', {
        method: 'POST',
        body: JSON.stringify({ secret, displayName }),
      });
      await enterSession(result.sessionToken);
    },
    [enterSession, request],
  );

  const authenticate = useCallback(async () => {
    const provider = snapshot.providers.find((candidate) => candidate.id === 'github');
    if (!provider?.ready) throw new Error('Human 登录尚未配置');
    const intent = resolveHumanAuthIntent(snapshot.phase, entryModeFromHash(location.hash));
    authWindow.current?.close();
    const openedWindow = window.open('about:blank', HUMAN_AUTH_WINDOW_NAME, 'popup,width=720,height=760');
    if (!openedWindow) throw new Error('浏览器阻止了登录窗口，请允许此页面打开窗口后重试');
    authWindow.current = openedWindow;
    try {
      const result = await request<HumanAuthBeginResult>('/api/auth/github/begin', {
        method: 'POST',
        body: JSON.stringify(intent),
      });
      const authorizationUrl = new URL(result.authorizationUrl);
      if (authorizationUrl.protocol !== 'https:') throw new Error('Human 登录地址不安全');
      openedWindow.location.assign(authorizationUrl.href);
    } catch (error) {
      openedWindow.close();
      if (authWindow.current === openedWindow) authWindow.current = null;
      throw error;
    }
  }, [request, snapshot.phase, snapshot.providers]);

  const authenticatePasscode = useCallback(async ({ handle, passcode, displayName, secret, inviteToken }: PasscodeCredentials) => {
    const action = secret ? 'setup' : inviteToken ? 'redeem' : 'login';
    const result = await request<{ completed: true; sessionToken?: string; collectiveId?: string | null }>(
      '/api/auth/passcode/' + action,
      { method: 'POST', body: JSON.stringify({ handle, passcode, displayName, secret, inviteToken, directSession: true }) },
    );
    if (result.completed !== true) throw new Error('登录没有完成，请重试。');
    if (result.sessionToken) await enterSession(result.sessionToken, result.collectiveId ?? undefined);
    else await finishAuthCompletion({ request, enterSession, setSnapshot, isCancelled: () => false });
  }, [enterSession, request, setSnapshot]);

  const authenticateInvitation = useCallback(async (input: InvitationCredentials) => {
    const setup = 'secret' in input;
    const result = await request<{ completed: true; sessionToken: string; collectiveId: string | null }>(
      '/api/auth/invite/' + (setup ? 'setup' : 'redeem'),
      { method: 'POST', body: JSON.stringify(input) },
    );
    if (result.completed !== true || !/^[A-Za-z0-9_-]{43}$/u.test(result.sessionToken))
      throw new Error('加入没有完成，请重试。');
    managedInvite.current = true;
    let saved = false;
    try {
      if (window.parent === window) {
        localStorage.setItem(`${SESSION_KEY}:${location.origin}`, result.sessionToken);
        saved = true;
      } else {
        const frame = pluginHostFrame();
        if (frame) {
          await frame.request('v1/session', 'POST', { serviceOrigin: location.origin, sessionToken: result.sessionToken });
          saved = true;
        }
      }
    } catch {
      // The invitation has already been consumed. Keep this browser session usable.
    }
    await enterSession(result.sessionToken, result.collectiveId ?? undefined, false);
    if (!saved) setSnapshot((current) => ({ ...current, notice: '本机未能保存凭证。重开后可能需要一条新的邀请链接。' }));
  }, [enterSession, request, setSnapshot]);

  const switchAccount = useCallback(() => {
    ++sessionGeneration.current;
    token.current = null;
    authWindow.current?.close();
    authWindow.current = null;
    if (managedInvite.current) void clearInvitationToken().catch(() => undefined);
    sessionStorage.removeItem(`${SESSION_KEY}:${location.origin}`);
    setSnapshot((current) => ({
      ...current,
      phase: 'entry',
      me: undefined,
      collective: undefined,
      restrictedScope: undefined,
      events: [],
      channels: undefined,
      collaboration: undefined,
      participants: undefined,
      members: undefined,
      notice: undefined,
      error: undefined,
      delivery: { kind: 'idle' },
    }));
  }, [clearInvitationToken, setSnapshot]);

  return {
    token,
    request,
    binaryRequest,
    loadMe,
    invitationMode,
    bootstrap,
    authenticate,
    authenticatePasscode,
    authenticateInvitation,
    configureProvider,
    switchAccount,
  };
}

export { CollectiveClientRequestError, collectiveClientErrorMessage } from './client-request.js';
