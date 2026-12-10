export type HumanAuthProviderId = 'github' | 'passcode' | 'invite';

export function parseHumanAuthProviders(value: string | undefined): readonly HumanAuthProviderId[] {
  if (!value?.trim()) return ['github'];
  const providers = value.split(',').map((provider) => provider.trim());
  if (!providers.every((provider): provider is HumanAuthProviderId => provider === 'github' || provider === 'passcode' || provider === 'invite'))
    throw new Error('COLLECTIVE_AUTH_PROVIDERS must contain github, passcode or invite');
  return [...new Set(providers)];
}

export interface ExternalHumanIdentity {
  readonly providerSubject: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
}

export type HumanAuthProviderReadiness =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: 'not_configured' };

export interface HumanAuthProvider {
  readonly id: 'github';
  readonly readiness: HumanAuthProviderReadiness;
  authorizationUrl(input: { readonly state: string; readonly redirectUri: string }): string;
  authenticate(input: { readonly code: string; readonly redirectUri: string }): Promise<ExternalHumanIdentity>;
}
