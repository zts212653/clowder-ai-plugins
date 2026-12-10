import { CollectiveServiceError } from './errors.js';
import { channelRecordKey, initialChannelRecord } from './channel-authority.js';
import type { HumanAuthProvider, HumanAuthProviderId } from './human-auth-provider.js';
import { HumanAuthRateLimit } from './human-auth-rate-limit.js';
import type { HumanAuthBindingRecord } from './human-auth-state.js';
import { type AuthenticatedHuman, findHumanAuthBinding, requireHumanAuthBinding, resolveSession } from './identity-session.js';
import { listInvites, previewInvite, revokeInvite } from './invite-lifecycle.js';
import {
  applyAuthenticatedIdentity,
  createHumanRecord,
  createHumanSession,
  findAuthAttempt,
  requiredIdentityLabel,
  validateExternalIdentity,
  validateInvite,
  validatePendingAttempt,
} from './human-auth-transitions.js';
import { requireMembership, requireSteward } from './membership-authority.js';
import { PasscodeHumanAuthProvider } from './passcode-human-auth-provider.js';
import {
  createSecret,
  createStableId,
  digestSecret,
  type PersistentServiceState,
  secretMatches,
} from './persistence.js';
import { assertProviderSetupAuthorization, type ProviderSetupAuthority } from './provider-setup-authorization.js';
import {
  type CollectiveRecord,
  type HumanAuthIntent,
  type HumanRecord,
  membershipKey,
  type MutableServiceState,
  type ServiceState,
} from './state.js';

export { requireMembership, requireSteward };
export { requireHumanAuthBinding, resolveSession } from './identity-session.js';
export type { AuthenticatedHuman } from './identity-session.js';

export type BeginHumanAuthIntent =
  | { readonly kind: 'bind' }
  | { readonly kind: 'accept_invite'; readonly inviteToken: string }
  | { readonly kind: 'login' };

export type PasscodeAuthRequest = { handle: string; passcode: string } & (
  | { kind: 'setup'; secret: string; displayName: string }
  | { kind: 'redeem'; inviteToken: string; displayName: string }
  | { kind: 'login' }
);

export type InvitationAuthRequest =
  | { kind: 'setup'; secret: string; displayName: string; collectiveName?: string }
  | { kind: 'redeem'; inviteToken: string; displayName: string };

export class CollectiveIdentityStore {
  private readonly inviteLimit = new HumanAuthRateLimit();
  private readonly passcode?: PasscodeHumanAuthProvider;

  constructor(
    private readonly persistence: PersistentServiceState,
    private readonly now: () => number,
    private readonly humanAuthProvider?: HumanAuthProvider,
    private humanAuthRedirectUri = 'http://127.0.0.1/api/auth/github/callback',
    private readonly humanAuthProviderIds: readonly HumanAuthProviderId[] = ['github'],
  ) {
    if (humanAuthProviderIds.includes('passcode')) this.passcode = new PasscodeHumanAuthProvider();
  }

  configureHumanAuthRedirectUri(value: string): void {
    this.humanAuthRedirectUri = value;
  }

  getHumanAuthRedirectUri(): string {
    return this.humanAuthRedirectUri;
  }

  async consumeBootstrap(input: { secret: string; displayName: string }) {
    const displayName = requiredIdentityLabel(input.displayName, 'displayName');
    return this.persistence.transaction((state) => {
      const now = this.now();
      if (!this.humanAuthProviderIds.includes('github'))
        throw new CollectiveServiceError('AUTH_PROVIDER_NOT_READY', 'Use an enabled provider for owner setup', 503);
      return createHumanSession(state, registerBootstrapOwner(state, input.secret, displayName, now), now);
    });
  }

  async requireSession(sessionToken: string): Promise<AuthenticatedHuman> {
    return resolveSession(this.persistence.snapshot(), sessionToken);
  }

  authorizeProviderSetup(input: ProviderSetupAuthority): void {
    assertProviderSetupAuthorization(
      this.persistence.snapshot(),
      this.now(),
      input,
      (state, token) => resolveSession(state, token).human.humanId,
    );
  }

  async createCollective(input: { sessionToken: string; name: string }): Promise<CollectiveRecord> {
    const name = requiredIdentityLabel(input.name, 'name');
    return this.persistence.transaction((state) => {
      const { human } = resolveSession(state, input.sessionToken);
      const createsInitialBootstrapCollective =
        state.bootstrap.ownerHumanId === human.humanId && Object.keys(state.collectives).length === 0;
      if (!createsInitialBootstrapCollective) requireHumanAuthBinding(state, human.humanId);
      return createCollectiveRecord(state, name, human.humanId, this.now());
    });
  }

  async listCollectives(sessionToken: string): Promise<CollectiveRecord[]> {
    const state = this.persistence.snapshot();
    const { human } = resolveSession(state, sessionToken);
    requireHumanAuthBinding(state, human.humanId);
    const collectiveIds = Object.values(state.memberships)
      .filter((membership) => membership.humanId === human.humanId && membership.status === 'active')
      .map((membership) => membership.collectiveId);
    return collectiveIds
      .map((collectiveId) => state.collectives[collectiveId])
      .filter((collective): collective is CollectiveRecord => collective !== undefined);
  }

  async getHumanProjection(sessionToken: string) {
    const state = this.persistence.snapshot();
    const { human } = resolveSession(state, sessionToken);
    const binding = findHumanAuthBinding(state, human.humanId);
    const collectives = Object.values(state.memberships)
      .filter((membership) => membership.humanId === human.humanId && membership.status === 'active')
      .map((membership) => ({
        ...state.collectives[membership.collectiveId],
        role: membership.role,
      }))
      .filter((collective) => collective.collectiveId !== undefined);
    return {
      human,
      auth: binding
        ? {
            provider: binding.provider,
            handle: binding.handle,
          }
        : null,
      collectives,
    };
  }

  async createInvite(input: { sessionToken: string; collectiveId: string; ttlMs?: number }) {
    return this.persistence.transaction((state) => {
      const auth = resolveSession(state, input.sessionToken);
      requireHumanAuthBinding(state, auth.human.humanId);
      requireSteward(state, input.collectiveId, auth.human.humanId);
      const now = this.now();
      const inviteToken = createSecret();
      const inviteId = createStableId('invite_');
      state.invites[inviteId] = {
        inviteId,
        collectiveId: input.collectiveId,
        tokenDigest: digestSecret(inviteToken),
        createdByHumanId: auth.human.humanId,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + (input.ttlMs ?? 24 * 60 * 60 * 1_000)).toISOString(),
      };
      return { inviteId, inviteToken, collectiveId: input.collectiveId, expiresAt: state.invites[inviteId].expiresAt };
    });
  }

  listInvites(input: { sessionToken: string; collectiveId: string; limit: number; cursor?: string }) {
    return listInvites(this.persistence, this.now(), input);
  }

  previewInvite(inviteToken: string) {
    return previewInvite(this.persistence, this.now(), inviteToken);
  }

  revokeInvite(input: { sessionToken: string; collectiveId: string; inviteId: string }) {
    return revokeInvite(this.persistence, this.now, input);
  }

  getHumanAuthProviders() {
    const provider = this.humanAuthProvider;
    return this.humanAuthProviderIds.map((id) => id !== 'github'
      ? { id, ready: true as const, setupSupported: false as const }
      : {
        id,
        ready: provider?.id === 'github' && provider.readiness.ready,
        ...(!(provider?.id === 'github' && provider.readiness.ready)
          ? { reason: provider?.readiness.ready === false ? provider.readiness.reason : ('not_configured' as const) }
          : {}),
      });
  }

  async beginHumanAuth(input: {
    provider: 'github';
    intent: BeginHumanAuthIntent;
    sessionToken?: string;
    ttlMs?: number;
  }) {
    const provider = this.requireReadyProvider(input.provider);
    const stateSecret = createSecret();
    const now = this.now();
    const attempt = await this.persistence.transaction((state) => {
      const intent = resolveAuthIntent(state, input.intent, input.sessionToken, now);
      const attemptId = createStableId('auth_attempt_');
      const createdAt = new Date(now).toISOString();
      const expiresAt = new Date(now + (input.ttlMs ?? 10 * 60 * 1_000)).toISOString();
      state.humanAuthAttempts[attemptId] = {
        attemptId,
        provider: input.provider,
        stateDigest: digestSecret(stateSecret),
        intent,
        redirectUri: this.humanAuthRedirectUri,
        createdAt,
        expiresAt,
      };
      return { attemptId, expiresAt };
    });
    return {
      ...attempt,
      provider: input.provider,
      state: stateSecret,
      authorizationUrl: provider.authorizationUrl({ state: stateSecret, redirectUri: this.humanAuthRedirectUri }),
    };
  }

  async completeHumanAuth(input: { provider: 'github'; state: string; code: string; ttlMs?: number }) {
    const provider = this.requireReadyProvider(input.provider);
    const before = this.persistence.snapshot();
    const attempt = findAuthAttempt(before, input.provider, input.state);
    validatePendingAttempt(attempt, this.now());
    const identity = await provider.authenticate({ code: input.code, redirectUri: attempt.redirectUri });
    validateExternalIdentity(identity);
    return this.persistence.transaction((state) => {
      const currentAttempt = findAuthAttempt(state, input.provider, input.state);
      const now = this.now();
      validatePendingAttempt(currentAttempt, now);
      const result = applyAuthenticatedIdentity(state, currentAttempt.intent, input.provider, identity, now);
      currentAttempt.consumedAt = new Date(now).toISOString();
      return issueCompletion(state, result, now, input.ttlMs);
    });
  }

  async completePasscodeAuth(input: PasscodeAuthRequest, source: string, legacyCookie: boolean) {
    const issue = (state: MutableServiceState, result: { human: HumanRecord; collectiveId?: string }, now: number) => {
      const { sessionToken } = createHumanSession(state, result.human, now);
      const completionToken = legacyCookie ? issueCompletion(state, result, now).completionToken : undefined;
      return { sessionToken, collectiveId: result.collectiveId ?? null, completionToken };
    };
    const provider = this.passcode;
    if (!provider) throw new CollectiveServiceError('AUTH_PROVIDER_NOT_READY', 'Passcode authentication is disabled', 503);
    const handle = provider.handle(input.handle);
    const now = this.now();
    provider.admit(input.kind, source, input.kind === 'redeem' ? digestSecret(input.inviteToken) : handle, now);
    const before = this.persistence.snapshot();
    if (input.kind === 'login') {
      const binding = findPasscodeBinding(before, handle);
      const verified = await provider.matches(input.passcode, binding?.passcode);
      if (!verified || !binding) invalidPasscode();
      return this.persistence.transaction((state) => {
        const current = state.humanAuthBindings[binding.bindingId];
        const human = current ? state.humans[current.humanId] : undefined;
        if (!human || current?.provider !== provider.id || current.passcode.digest !== binding.passcode.digest) invalidPasscode();
        const at = this.now();
        const result = applyAuthenticatedIdentity(state, { kind: 'login' }, provider.id, provider.identity(handle, human.displayName), at);
        return issue(state, result, at);
      });
    }

    const displayName = requiredIdentityLabel(input.displayName, 'displayName');
    const intent = input.kind === 'redeem'
      ? resolveAuthIntent(before, { kind: 'accept_invite', inviteToken: input.inviteToken }, undefined, now)
      : undefined;
    if (input.kind === 'setup') requireBootstrap(before, input.secret, now);
    const verifier = await provider.enroll(input.passcode);
    return this.persistence.transaction((state) => {
      const at = this.now();
      if (findPasscodeBinding(state, handle))
        throw new CollectiveServiceError('AUTH_IDENTITY_CONFLICT', 'This sign-in handle is already registered', 409);
      const ownerIntent = input.kind === 'setup'
        ? { kind: 'bind' as const, humanId: registerBootstrapOwner(state, input.secret, displayName, at).humanId }
        : intent!;
      const result = applyAuthenticatedIdentity(state, ownerIntent, provider.id, provider.identity(handle, displayName), at, verifier);
      return issue(state, result, at);
    });
  }

  async completeInvitationAuth(input: InvitationAuthRequest, source: string) {
    if (!this.humanAuthProviderIds.includes('invite'))
      throw new CollectiveServiceError('AUTH_PROVIDER_NOT_READY', 'Invitation authentication is disabled', 503);
    const credential = input.kind === 'setup' ? input.secret : input.inviteToken;
    this.inviteLimit.admit(input.kind, source, digestSecret(credential), this.now());
    const displayName = requiredIdentityLabel(input.displayName, 'displayName');
    const collectiveName = input.kind === 'setup' && input.collectiveName !== undefined
      ? requiredIdentityLabel(input.collectiveName, 'collectiveName') : undefined;
    return this.persistence.transaction((state) => {
      const now = this.now();
      const intent = input.kind === 'setup'
        ? { kind: 'bind' as const, humanId: registerBootstrapOwner(state, input.secret, displayName, now).humanId }
        : resolveAuthIntent(state, { kind: 'accept_invite', inviteToken: input.inviteToken }, undefined, now);
      const handle = createStableId('invite_');
      const { human, collectiveId } = applyAuthenticatedIdentity(
        state, intent, 'invite', { providerSubject: handle, handle, displayName }, now,
      );
      const { sessionToken } = createHumanSession(state, human, now);
      return {
        completed: true as const,
        sessionToken,
        collectiveId: collectiveName !== undefined
          ? createCollectiveRecord(state, collectiveName, human.humanId, now).collectiveId
          : collectiveId ?? null,
      };
    });
  }

  async revokeInvitationSessions(input: { sessionToken: string; collectiveId: string; humanId: string }) {
    return this.persistence.transaction((state) => {
      const { human } = resolveSession(state, input.sessionToken);
      requireHumanAuthBinding(state, human.humanId);
      requireSteward(state, input.collectiveId, human.humanId);
      const membership = requireMembership(state, input.collectiveId, input.humanId);
      if (membership.role !== 'member' || findHumanAuthBinding(state, input.humanId)?.provider !== 'invite' ||
          Object.values(state.memberships).some((item) => item.humanId === input.humanId &&
            item.collectiveId !== input.collectiveId && item.status === 'active'))
        throw new CollectiveServiceError('FORBIDDEN', 'This invitation credential cannot be revoked here', 403);
      for (const session of Object.values(state.sessions)) {
        if (session.humanId === input.humanId) delete state.sessions[session.sessionId];
      }
      return { revoked: true };
    });
  }

  async exchangeHumanAuthCompletion(completionToken: string) {
    return this.persistence.transaction((state) => {
      const completion = Object.values(state.humanAuthCompletions).find((candidate) =>
        secretMatches(completionToken, candidate.tokenDigest),
      );
      if (!completion) {
        throw new CollectiveServiceError('AUTH_COMPLETION_INVALID', 'Human auth completion is invalid', 401);
      }
      if (completion.consumedAt) {
        throw new CollectiveServiceError('AUTH_COMPLETION_CONSUMED', 'Human auth completion was already consumed', 409);
      }
      const now = this.now();
      if (Date.parse(completion.expiresAt) < now) {
        throw new CollectiveServiceError('AUTH_COMPLETION_EXPIRED', 'Human auth completion expired', 410);
      }
      const human = state.humans[completion.humanId];
      if (!human) {
        throw new CollectiveServiceError('AUTH_COMPLETION_INVALID', 'Human auth completion is invalid', 401);
      }
      const session = createHumanSession(state, human, now, completion.sessionId);
      completion.consumedAt = new Date(now).toISOString();
      return {
        ...session,
        ...(completion.collectiveId ? { collectiveId: completion.collectiveId } : {}),
      };
    });
  }

  async joinInvite(input: { inviteToken: string; displayName: string }) {
    requiredIdentityLabel(input.displayName, 'displayName');
    throw new CollectiveServiceError(
      'HUMAN_AUTH_REQUIRED',
      'Authenticate a Human identity before accepting an invite',
      401,
    );
  }

  private requireReadyProvider(providerId: HumanAuthProviderId): HumanAuthProvider {
    const provider = this.humanAuthProvider;
    if (!this.humanAuthProviderIds.includes(providerId) || !provider || provider.id !== providerId || !provider.readiness.ready) {
      throw new CollectiveServiceError('AUTH_PROVIDER_NOT_READY', 'Human auth provider is not configured', 503);
    }
    return provider;
  }
}

function findPasscodeBinding(state: ServiceState, handle: string) {
  return Object.values(state.humanAuthBindings).find((binding): binding is Extract<HumanAuthBindingRecord, { provider: 'passcode' }> =>
    binding.provider === 'passcode' && binding.providerSubject === handle,
  );
}

function invalidPasscode(): never {
  throw new CollectiveServiceError('AUTH_PASSCODE_INVALID', 'The handle or passcode is incorrect', 401);
}

function requireBootstrap(state: ServiceState, secret: string, now: number): void {
  if (state.bootstrap.consumedAt)
    throw new CollectiveServiceError('BOOTSTRAP_ALREADY_CONSUMED', 'Owner bootstrap was already consumed', 409);
  if (Date.parse(state.bootstrap.expiresAt) < now)
    throw new CollectiveServiceError('BOOTSTRAP_EXPIRED', 'Owner bootstrap expired', 410);
  if (!secretMatches(secret, state.bootstrap.tokenDigest))
    throw new CollectiveServiceError('INVALID_BOOTSTRAP', 'Owner bootstrap is invalid', 401);
}

function createCollectiveRecord(state: MutableServiceState, name: string, humanId: string, now: number): CollectiveRecord {
  const collective: CollectiveRecord = {
    collectiveId: createStableId('col_'),
    name,
    createdByHumanId: humanId,
    createdAt: new Date(now).toISOString(),
  };
  state.collectives[collective.collectiveId] = collective;
  state.memberships[membershipKey(collective.collectiveId, humanId)] = {
    collectiveId: collective.collectiveId,
    humanId: humanId,
    role: 'steward',
    joinedAt: collective.createdAt,
    status: 'active',
    revision: 1,
    history: [{ revision: 1, action: 'joined', at: collective.createdAt, role: 'steward' }],
  };
  state.events[collective.collectiveId] = [];
  const initialChannel = initialChannelRecord({
    collectiveId: collective.collectiveId,
    createdByHumanId: humanId,
    createdAt: collective.createdAt,
    createdVia: 'bootstrap',
  });
  state.channels[channelRecordKey(collective.collectiveId, initialChannel.channelId)] = initialChannel;
  return collective;
}

function registerBootstrapOwner(state: MutableServiceState, secret: string, displayName: string, now: number) {
  requireBootstrap(state, secret, now);
  const owner = createHumanRecord(state, displayName, now);
  state.bootstrap.consumedAt = new Date(now).toISOString();
  state.bootstrap.ownerHumanId = owner.humanId;
  return owner;
}

function issueCompletion(state: MutableServiceState, result: { human: HumanRecord; collectiveId?: string }, now: number, ttlMs = 300_000) {
  const completionToken = createSecret();
  const completionId = createStableId('auth_completion_');
  state.humanAuthCompletions[completionId] = {
    completionId,
    tokenDigest: digestSecret(completionToken),
    sessionId: createStableId('session_'),
    humanId: result.human.humanId,
    ...(result.collectiveId ? { collectiveId: result.collectiveId } : {}),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };
  return { completionId, completionToken, ...result };
}

function resolveAuthIntent(
  state: ServiceState,
  intent: BeginHumanAuthIntent,
  sessionToken: string | undefined,
  now: number,
): HumanAuthIntent {
  if (intent.kind === 'bind') {
    if (!sessionToken) {
      throw new CollectiveServiceError('AUTHENTICATION_REQUIRED', 'A Human session is required to bind identity', 401);
    }
    return { kind: 'bind', humanId: resolveSession(state, sessionToken).human.humanId };
  }
  if (intent.kind === 'login') return intent;
  const invite = Object.values(state.invites).find((candidate) =>
    secretMatches(intent.inviteToken, candidate.tokenDigest),
  );
  validateInvite(invite, now);
  return { kind: 'accept_invite', inviteId: invite.inviteId };
}
