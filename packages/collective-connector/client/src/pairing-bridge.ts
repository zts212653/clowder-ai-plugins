import {
  type CollectivePairingBridgeErrorCode,
  type CollectivePairingHostRequest,
  type CollectivePairingIntent,
  type CollectivePairingMessage,
  collectivePairingHostRequestSchema,
} from '@collective/contracts';
import type { ClientPhase } from './client-types.js';
import { z } from 'zod';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { pluginHostFrame } from './plugin-frame-bridge.js';

export const PAIRING_PENDING_NOTICE = 'Clowder AI 正在安全托管连接凭据…';

const currentConnections = z.object({ connections: z.array(z.object({
  serviceUrl: z.string(), collectiveId: z.string(), authorizedHumanId: z.string().optional(), authorityStatus: z.string(),
})) });
const currentRoster = z.object({ fingerprint: z.string() });

export async function pairThroughPluginFrame(options: {
  host: Pick<NonNullable<ReturnType<typeof pluginHostFrame>>, 'request'>;
  collectiveId: string;
  humanId: string;
  requestIntent: FreshPairingIntentOptions['requestIntent'];
}) {
  const { host, collectiveId, humanId } = options;
  const hostOrigin = new URLSearchParams(location.search).get('hostOrigin');
  if (!hostOrigin) throw new Error('暂时无法连接本地 Café。');
  const serviceUrl = location.origin;
  const isConnected = async () => {
    const { connections } = currentConnections.parse(await host.request('connections'));
    return connections.some(connection => connection.serviceUrl === serviceUrl && connection.collectiveId === collectiveId &&
      connection.authorizedHumanId === humanId && connection.authorityStatus === 'connected');
  };
  if (await isConnected()) return true;
  const { fingerprint } = currentRoster.parse(await host.request('entry-roster'));
  const intent = await options.requestIntent({ collectiveId, hostOrigin, nonce: crypto.randomUUID().replaceAll('-', '') });
  await host.request('pair', 'POST', { serviceUrl, intent, endpointLabel: `Clowder AI on ${new URL(hostOrigin).host}`,
    rosterFingerprint: fingerprint, excludedCatIds: [] });
  if (!(await isConnected())) throw new Error('未确认本地 Café 的连接状态，请重试。');
  return true;
}

export type PluginPairingStatus = 'pending' | 'paired' | 'unpaired';

export function useAutomaticPluginPairing(key: string | undefined, pair: () => Promise<void>, onError: (error: unknown) => void) {
  const attempted = useRef<string>();
  const inFlight = useRef<{ key: string; request: Promise<void> }>();
  const [result, setResult] = useState<{ key: string; status: PluginPairingStatus }>();
  const connect = useCallback(() => {
    if (!key) return Promise.resolve();
    if (inFlight.current?.key === key) return inFlight.current.request;
    setResult({ key, status: 'pending' });
    const request = pair().then(
      () => {
        if (inFlight.current?.request === request) setResult({ key, status: 'paired' });
      },
      (error: unknown) => {
        if (inFlight.current?.request === request) setResult({ key, status: 'unpaired' });
        throw error;
      },
    ).finally(() => {
      if (inFlight.current?.request === request) inFlight.current = undefined;
    });
    inFlight.current = { key, request };
    return request;
  }, [key, pair]);
  useEffect(() => {
    if (!key) {
      attempted.current = undefined;
      return;
    }
    if (attempted.current === key) return;
    attempted.current = key;
    void connect().catch(error => {
      if (attempted.current === key) onError(error);
    });
  }, [connect, key, onError]);
  return { status: key ? (result?.key === key ? result.status : 'pending') : undefined, connect };
}

export interface PairingRequestEvent {
  readonly origin: string;
  readonly source: unknown;
  readonly data: unknown;
}

export interface FreshPairingIntentOptions {
  readonly collectiveId: string;
  readonly hostOrigin: string;
  readonly serviceUrl: string;
  readonly createNonce: () => string;
  readonly requestIntent: (input: {
    readonly collectiveId: string;
    readonly hostOrigin: string;
    readonly nonce: string;
  }) => Promise<CollectivePairingIntent>;
  readonly postToHost: (message: CollectivePairingMessage, targetOrigin: string) => void;
}

interface PairingAvailabilityOptions {
  readonly collectiveId: string | undefined;
  readonly unavailableCode?: Exclude<CollectivePairingBridgeErrorCode, 'pairing_failed'>;
  readonly hostOrigin: string;
  readonly serviceUrl: string;
  readonly postToHost: FreshPairingIntentOptions['postToHost'];
}

interface PairingResponseOptions extends Omit<FreshPairingIntentOptions, 'collectiveId'> {
  readonly collectiveId: string | undefined;
  readonly unavailableCode?: Exclude<CollectivePairingBridgeErrorCode, 'pairing_failed'>;
  readonly classifyError?: (error: unknown) => CollectivePairingBridgeErrorCode;
}

export function resolvePairingAuthority(input: {
  readonly phase: ClientPhase;
  readonly hasSession: boolean;
  readonly collective: { readonly collectiveId: string; readonly role: 'steward' | 'member' } | undefined;
}): Pick<PairingAvailabilityOptions, 'collectiveId' | 'unavailableCode'> {
  if (input.phase === 'unavailable') return { collectiveId: undefined, unavailableCode: 'client_unavailable' };
  if (!input.hasSession) return { collectiveId: undefined, unavailableCode: 'session_required' };
  if (!input.collective) return { collectiveId: undefined, unavailableCode: 'collective_required' };
  return { collectiveId: input.collective.collectiveId, unavailableCode: 'client_unavailable' };
}

export function trustedPairingHostRequest(
  event: PairingRequestEvent,
  hostOrigin: string,
  parent: unknown,
): CollectivePairingHostRequest | undefined {
  if (event.origin !== hostOrigin || event.source !== parent) return undefined;
  const parsed = collectivePairingHostRequestSchema.safeParse(event.data);
  return parsed.success ? parsed.data : undefined;
}

export function isTrustedPairingRequest(event: PairingRequestEvent, hostOrigin: string, parent: unknown): boolean {
  return trustedPairingHostRequest(event, hostOrigin, parent)?.type === 'collective:request-pairing';
}

export function announcePairingAvailability(options: PairingAvailabilityOptions): void {
  options.postToHost(
    options.collectiveId
      ? { type: 'collective:pairing-ready', serviceUrl: options.serviceUrl }
      : {
          type: 'collective:pairing-error',
          serviceUrl: options.serviceUrl,
          code: options.unavailableCode ?? 'session_required',
        },
    options.hostOrigin,
  );
}

export async function emitFreshPairingIntent(options: FreshPairingIntentOptions): Promise<void> {
  const intent = await options.requestIntent({
    collectiveId: options.collectiveId,
    hostOrigin: options.hostOrigin,
    nonce: options.createNonce(),
  });
  options.postToHost(
    {
      type: 'collective:pairing-intent',
      serviceUrl: options.serviceUrl,
      intent,
    },
    options.hostOrigin,
  );
}

export async function respondToPairingRequest(
  options: PairingResponseOptions,
): Promise<'paired' | CollectivePairingBridgeErrorCode> {
  if (!options.collectiveId) {
    announcePairingAvailability(options);
    return options.unavailableCode ?? 'session_required';
  }
  try {
    await emitFreshPairingIntent({ ...options, collectiveId: options.collectiveId });
    return 'paired';
  } catch (error) {
    const code = options.classifyError?.(error) ?? 'pairing_failed';
    options.postToHost({ type: 'collective:pairing-error', serviceUrl: options.serviceUrl, code }, options.hostOrigin);
    return code;
  }
}
