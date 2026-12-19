import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CONVERSATION_PAGE,
  MESSAGES_PAGE_DEFAULT,
  MESSAGES_PAGE_MAX,
  PAIR_FAILURES_PER_MINUTE,
  SEND_BODY_MAX_BYTES,
} from '../constants.js';
import { cursorFor, mapMessage } from '../model/messages.js';
import { bubbleCliOf, processSteps, processViewOf } from '../model/process.js';
import type { CatRef, ConversationDraft, Message } from '../model/protocol.js';
import { PairingRejected, WatchPairingRejected, type DeviceRecord, type DeviceRegistry } from '../pairing/devices.js';
import type { SseHub } from '../sse/hub.js';
import type { LabelKeeper } from '../state/label-keeper.js';
import { hydrateProposals } from '../state/proposal-hydration.js';
import type { Logger } from '../state/schedule.js';
import type { GatewayStore, UpstreamThread } from '../state/store.js';
import type { Sync } from '../state/sync.js';
import { readDraft, writeDraftText, type HostDraft } from '../upstream/draft.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { createThread, findMessage, previewRouting, readMessages, type MessagePage } from '../upstream/reads.js';
import { readThreadInto, takeThreadAnswer } from '../state/thread-reads.js';
import { createAvatarRoute, type AvatarResizer } from './avatars.js';
import { createHomeHappeningRoutes } from './home-happening-routes.js';
import { createHomeRoutes } from './home-routes.js';
import { createHomeSettingsRoutes } from './home-settings-routes.js';
import { serveMedia } from './media.js';
import { createTasksRoutes } from './tasks-routes.js';
import { createTodoRoutes } from './todo-routes.js';
import { createWorksRoutes } from './works-routes.js';
import {
  buildQuoteContextAttachment,
  FILES_ONLY_TEXT,
  messageForm,
  PICTURES_ONLY_TEXT,
  SEND_TOTAL_ATTACHMENTS_MAX,
  sendFilesOf,
  sendImagesOf,
  sendQuoteOf,
  type SendFile,
  type SendImage,
  type SendQuote,
} from './send-images.js';
import {
  createRoutingPreviewRoute,
  optionalPreferredCats,
} from './routing-preview.js';
import { bearer, HttpError, readJson, sendError, sendJson, str, upstreamFailure } from './io.js';

export interface RouteServices {
  readonly sync: Sync;
  readonly store: GatewayStore;
  readonly upstream: UpstreamClient;
  readonly hub: SseHub;
  readonly labels: LabelKeeper;
  readonly devices: DeviceRegistry;
  /** deviceId → the conversation that device has open. */
  readonly focus: Map<string, string | null>;
  /** iPhone deviceId → the conversation that phone has open in the foreground. */
  readonly phoneFocus?: Map<string, string | null>;
  readonly ownerName: () => Promise<string>;
  readonly webBase: string;
  /** Makes the small PNG the phone gets for a cat avatar. */
  readonly resizeAvatar: AvatarResizer;
  readonly log: Logger;
  readonly now: () => number;
}

/** One send of the owner's words, as the phone made it. */
interface OwnerSend {
  threadId: string;
  clientId: string;
  text: string;
  /** The cats the phone's line showed when the owner sent it; null when it showed none. */
  expectTo: string[] | null;
  /** Explicit target cats when overriding default thread routing (e.g. To-do plain reply to the asking cat); null when none. */
  mentions: string[] | null;
  /** Source message id this send replies to (e.g. To-do `@you` inline reply); null when none. */
  replyTo: string | null;
  draftRevision: number | null;
  /** Pictures sent with the words (a multipart send); null when none. */
  images: SendImage[] | null;
  /** Files sent with the words (a multipart send); null when none. */
  files: SendFile[] | null;
  /** Quoted message or excerpt attached as a host `quote` contextAttachment; null when none. */
  quote: SendQuote | null;
}

/** What the host did with a send, as its receipt says (`accepted` for a send it received just now). */
interface SendOutcome {
  messageId: string;
  status: Receipt['status'];
  draftRevision: number | null;
}

/**
 * cat-cafe's acceptance receipt for one owner message: on its way (`accepted`), delivered, canceled before any
 * cat got it (the queue withdrew it; history does not show it), or removed (deleted or withdrawn).
 */
interface Receipt {
  status: 'accepted' | 'delivered' | 'canceled' | 'removed';
  id: string;
  /** When the host received it. */
  at: number;
}
const RECEIPT_STATUSES = new Set<string>(['accepted', 'delivered', 'canceled', 'removed']);

const SENT_MEMORY = 2000;

/** A send this gateway made with one clientId: on its way until `answered`. */
interface SentEntry {
  readonly threadId: string;
  readonly result: Promise<SendOutcome>;
  answered: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READY_WAIT_MS = 15_000;
/** The host's limit for a draft's text. */
const DRAFT_MAX_CHARS = 100_000;
/** The host's answers when it cannot route to a cat the text @-s (the text alone decides whom a send goes to). */
const TARGET_REFUSALS = new Set(['INVALID_EXPLICIT_TARGETS', 'ROUTING_TARGET_UNAVAILABLE', 'ROUTING_CONFIRMATION_REQUIRED']);

/** The host's own limit for confirmed target cats. */
const MAX_TARGETS = 50;

/** 1 to `MAX_TARGETS` distinct non-blank cat ids of at most 200 characters, else undefined. */
function catIdList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TARGETS) return undefined;
  if (!value.every((v) => typeof v === 'string' && v.trim() && v.length <= 200)) return undefined;
  return new Set(value).size === value.length ? (value as string[]) : undefined;
}


const isRevision = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function createRoutes(s: RouteServices) {
  const pairFailures: number[] = [];
  const sent = new Map<string, SentEntry>();

  async function requireDevice(req: IncomingMessage): Promise<DeviceRecord> {
    const key = bearer(req);
    const device = key ? await s.devices.authenticate(key) : null;
    if (!device) throw new HttpError(401, 'device_unknown', 'This device is not paired (or was removed); pair again');
    return device;
  }

  function requireNotRevoked(device: DeviceRecord): void {
    if (s.devices.isRevoked(device.deviceId)) throw new HttpError(401, 'device_unknown', 'This device is not paired (or was removed); pair again');
  }

  async function requireConversation(id: string): Promise<void> {
    let known: boolean;
    try {
      known = await s.sync.loadThread(id);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!known) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
  }

  /**
   * Read the thread itself again: the host sends no event when its labels or its process view
   * (`bubbleCli`) change on the desktop, and opening a conversation should show both as they are now.
   */
  async function refreshConversation(threadId: string): Promise<void> {
    let thread: UpstreamThread | null;
    try {
      // A read that overlapped a write for it is read again, so the answer is never older than that write.
      thread = await readThreadInto(s.store, s.upstream, threadId);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!thread) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
  }

  /** The host draft for the conversation read; a draft the host cannot give never fails the read. */
  async function draftOf(threadId: string): Promise<ConversationDraft> {
    try {
      const { text, revision } = await readDraft(s.upstream, threadId);
      return { text, revision };
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404)) s.log('warn', 'mobile gateway: draft unavailable', { error: String(error) });
      return { text: '', revision: 0 };
    }
  }

  async function history(threadId: string, limit: number, before?: string): Promise<{ messages: Message[]; hasMore: boolean }> {
    let res: MessagePage;
    try {
      res = await readMessages(s.upstream, threadId, limit, before);
    } catch (error) {
      throw upstreamFailure(error);
    }
    const upstream = res.messages;
    await hydrateProposals(s.upstream, s.store, upstream, s.log);
    s.store.ingest(threadId, upstream);
    const messages = upstream
      .filter((m) => m.lifecycle?.status !== 'processing' || (m.content ?? '').trim())
      .map((m) => mapMessage(m, threadId, s.store.catNames, s.store.resolveProposal))
      .filter((m): m is Message => m !== null);
    return { messages, hasMore: Boolean(res.hasMore) };
  }

  /** Whom the host would send the next plain (empty-text) message to; undefined when the host cannot say. */
  async function defaultRecipientIdsOf(threadId: string): Promise<readonly string[] | undefined> {
    try {
      const preview = await previewRouting(s.upstream, threadId, '');
      return preview.targetCats;
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404)) {
        s.log('warn', 'mobile gateway: default routing preview unavailable', { threadId, error: String(error) });
      }
      return undefined;
    }
  }

  async function pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = s.now();
    while (pairFailures.length && now - pairFailures[0]! > 60_000) pairFailures.shift();
    if (pairFailures.length >= PAIR_FAILURES_PER_MINUTE) throw new HttpError(429, 'too_many_attempts', 'Too many pairing attempts; wait a minute');
    const body = await readJson(req);
    const code = str(body.code, 200);
    const deviceName = str(body.deviceName, 100);
    const platform = body.platform === 'ios' || body.platform === 'watchos' ? body.platform : null;
    if (!code || !deviceName || !platform) throw new HttpError(400, 'bad_request', 'code, deviceName and platform (ios | watchos) are required');
    try {
      const { device, deviceKey } = await s.devices.pair({ code, deviceName: deviceName.trim(), platform });
      sendJson(res, 200, { deviceId: device.deviceId, deviceKey, ownerName: await s.ownerName() });
    } catch (error) {
      if (error instanceof PairingRejected) {
        pairFailures.push(now);
        throw new HttpError(401, error.code, error.message);
      }
      throw error;
    }
  }

  /** A paired phone asks for the watch's own key and hands it over; a key it handed out before stops working. */
  async function pairWatch(phone: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const deviceName = str(body.deviceName, 100)?.trim();
    if (!deviceName) throw new HttpError(400, 'bad_request', 'deviceName is required');
    requireNotRevoked(phone);
    try {
      const { device, deviceKey, replaced } = await s.devices.pairWatch({ phoneId: phone.deviceId, deviceName });
      for (const id of replaced) {
        const hadFocus = s.focus.delete(id);
        s.hub.closeDevice(id);
        if (hadFocus) s.sync.focusChanged();
      }
      sendJson(res, 200, { deviceId: device.deviceId, deviceKey });
    } catch (error) {
      if (error instanceof WatchPairingRejected) throw new HttpError(error.code === 'phone_only' ? 403 : 401, error.code, error.message);
      throw error;
    }
  }

  async function sendMessage(threadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req, SEND_BODY_MAX_BYTES);
    const rawClientId = str(body.clientId, 64);
    const typed = typeof body.text === 'string' ? body.text : '';
    const draftRevision = body.draftRevision ?? null;
    if (!rawClientId || !UUID.test(rawClientId)) throw new HttpError(400, 'bad_request', 'clientId must be a UUID');
    const images = sendImagesOf(body.images);
    const files = sendFilesOf(body.files);
    const quote = sendQuoteOf(body.quote);
    if ((images?.length ?? 0) + (files?.length ?? 0) > SEND_TOTAL_ATTACHMENTS_MAX) {
      throw new HttpError(400, 'bad_files', `images and files together must be at most ${SEND_TOTAL_ATTACHMENTS_MAX}`);
    }
    if (!typed.trim() && !images && !files && !quote) throw new HttpError(400, 'bad_request', 'text is empty');
    // Pictures or files alone still go with words: the host takes no message without them unless contextAttachments is present.
    const text = typed.trim() ? typed : images ? PICTURES_ONLY_TEXT : files ? FILES_ONLY_TEXT : '';
    if (draftRevision !== null && !isRevision(draftRevision)) throw new HttpError(400, 'bad_request', 'draftRevision must be a non-negative integer');
    const expectTo = body.expectTo === undefined ? null : catIdList(body.expectTo);
    if (expectTo === undefined) throw new HttpError(400, 'bad_request', `expectTo must be 1 to ${MAX_TARGETS} distinct cat ids`);
    const mentions = body.mentions === undefined || body.mentions === null ? null : catIdList(body.mentions);
    if (mentions === undefined) throw new HttpError(400, 'bad_request', `mentions must be 1 to ${MAX_TARGETS} distinct cat ids`);
    if (expectTo && mentions) throw new HttpError(400, 'bad_request', 'expectTo and mentions cannot be used together');
    let replyTo: string | null = null;
    if (body.replyTo !== undefined && body.replyTo !== null) {
      const parsed = str(body.replyTo, 100)?.trim();
      if (!parsed || /[\r\n\0]/.test(parsed)) {
        throw new HttpError(400, 'bad_request', 'replyTo must be a non-empty message id of at most 100 characters');
      }
      replyTo = parsed;
    }
    if (body.retry !== undefined && typeof body.retry !== 'boolean') throw new HttpError(400, 'bad_request', 'retry must be true or left out');
    const retry = body.retry === true;
    // A UUID compared case-insensitively: normalized once here, so the upstream idempotency key, the
    // dedupe map, the 202 body and the echoed message all carry the same lowercase id.
    const clientId = rawClientId.toLowerCase();
    const previous = sent.get(clientId);
    if (previous && previous.threadId !== threadId) throw new HttpError(409, 'client_id_conflict', 'This clientId was used for another conversation');
    let entry = previous;
    // A retry is answered by what the host says now: an answer this gateway gave earlier may have been
    // withdrawn since (on another device). Only a send still on its way is shared with it; a plain resend
    // of an answered one gets that answer again.
    if (!entry || (retry && entry.answered)) {
      await requireConversation(threadId);
      const send: OwnerSend = { threadId, clientId, text, expectTo, mentions, replyTo, draftRevision, images, files, quote };
      const result = retry ? finishRetry(send) : firstSend(send);
      const fresh: SentEntry = { threadId, result, answered: false };
      entry = fresh;
      sent.set(clientId, fresh);
      if (sent.size > SENT_MEMORY) sent.delete(sent.keys().next().value!);
      // A failed send may be retried with the same clientId; the API's idempotency key keeps it single.
      result.then(
        () => (fresh.answered = true),
        () => {
          if (sent.get(clientId) === fresh) sent.delete(clientId);
        },
      );
    }
    const { messageId, status, draftRevision: draftAfter } = await entry.result;
    sendJson(res, 202, { clientId, messageId, status, draftRevision: draftAfter });
  }

  /**
   * A send the phone makes for the first time with this clientId, so nothing with it has reached the host.
   * With `expectTo` (the cats the phone's preview showed), what the owner saw is what is sent: the host's
   * routing for this text now must be those cats, and the message is pinned to them (confirmed targets), so
   * nothing that changes after this check moves it. Otherwise nothing is sent, and the answer says so for
   * certain.
   */
  async function firstSend(send: OwnerSend): Promise<SendOutcome> {
    if (send.expectTo) {
      const previewText = send.text || (send.images ? PICTURES_ONLY_TEXT : send.files ? FILES_ONLY_TEXT : '[引用]');
      const check = await checkRecipients(send.threadId, previewText, send.expectTo);
      if (!check.ok) throw check.error;
    }
    // New to the host, so its 202 is this send received now (not a replay of an earlier one).
    const id = await post(send);
    return settled(send, { status: 'accepted', id, at: s.now() });
  }

  /**
   * A retry: the phone sent this clientId before and does not know what came of it, so that send may have
   * reached the host, may still be on its way into it (a gateway that restarted while the host was storing it),
   * or may never have arrived. It is finished, never checked anew: what the host received decides (its
   * receipt); else the request goes again as it was, to the cats it named first, and the host's idempotent
   * admission keeps it one message either way. Its 202 may be a replay of a message canceled or removed since,
   * so the receipt read after it says what the phone hears. Only the host settles it: when it refuses this
   * request and still has no receipt, the outcome stays open (409 send_unsettled), never "not sent".
   */
  async function finishRetry(send: OwnerSend): Promise<SendOutcome> {
    const known = await receiptOf(send.threadId, send.clientId);
    if (known) return settled(send, known);
    try {
      const id = await post(send);
      return settled(send, (await receiptOf(send.threadId, send.clientId)) ?? { status: 'accepted', id, at: s.now() });
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'target_unavailable') throw error;
      const landed = await receiptOf(send.threadId, send.clientId);
      if (landed) return settled(send, landed);
      throw new HttpError(409, 'send_unsettled', `Not sent by this attempt, and an earlier one may still arrive: ${error.message}`);
    }
  }

  /**
   * Hands the message to the host, with `expectTo` pinned as confirmed targets or `mentions` forwarded
   * as explicit target cats (without either, the host reads the text's @s or the conversation's rule),
   * and optional `replyTo` binding to the source message; returns the id it answered with.
   */
  async function post({ threadId, clientId, text, expectTo, mentions, replyTo, images, files, quote }: OwnerSend): Promise<string> {
    const contextAttachments = quote
      ? [buildQuoteContextAttachment(threadId, quote, s.store.rawMessageContent(threadId, quote.messageId))]
      : null;
    const multipart = images !== null || files !== null;
    let response: { status: number; body: unknown };
    try {
      response = multipart
        ? await s.upstream.sendEncoded(
            'POST',
            '/api/messages',
            await messageForm(
              { content: text, threadId, idempotencyKey: clientId, confirmedTargetCats: expectTo, mentions, replyTo, contextAttachments },
              images ?? [],
              files ?? [],
            ),
          )
        : await s.upstream.send('POST', '/api/messages', {
            content: text,
            threadId,
            idempotencyKey: clientId,
            ...(expectTo ? { confirmedTargetCats: [...expectTo] } : {}),
            ...(mentions ? { mentions: [...mentions] } : {}),
            ...(replyTo ? { replyTo } : {}),
            ...(contextAttachments ? { contextAttachments } : {}),
          });
    } catch (error) {
      throw upstreamFailure(error);
    }
    const b = (response.body ?? {}) as { userMessageId?: string; code?: string; error?: unknown };
    if (response.status === 202 || response.status === 200) {
      if (!b.userMessageId) throw new HttpError(502, 'upstream_error', 'Cat Café accepted the message without an id');
      return b.userMessageId;
    }
    if (response.status === 429) throw new HttpError(429, 'queue_full', 'The conversation queue is full; try again shortly');
    if (b.code && TARGET_REFUSALS.has(b.code))
      throw new HttpError(409, 'target_unavailable', typeof b.error === 'string' && b.error ? b.error : 'Cat Café cannot reach that cat now');
    if (b.code === 'THREAD_NOT_FOUND') throw new HttpError(404, 'conversation_not_found', 'No such conversation');
    if (b.code === 'THREAD_DELETING') throw new HttpError(409, 'conversation_deleting', 'This conversation is being deleted');
    throw new HttpError(502, 'upstream_error', `Cat Café answered ${response.status}`);
  }

  /**
   * The host has this send: answered as its receipt says. A message on its way or delivered is echoed at the
   * time the host received it. One canceled before any cat got it, or removed (deleted or withdrawn), is not
   * published: the host's history does not show it either.
   */
  async function settled({ threadId, clientId, text, draftRevision, images, files, quote }: OwnerSend, receipt: Receipt): Promise<SendOutcome> {
    const hasAttachments = images !== null || files !== null;
    const echoedQuote = quote ? { text: quote.text, sourceMessageId: quote.messageId } : null;
    if (receipt.status === 'accepted' || receipt.status === 'delivered') {
      s.sync.ownerSent(threadId, receipt.id, clientId, text, receipt.at, hasAttachments, echoedQuote);
    }
    const draftAfter = draftRevision === null ? null : await takeSentText(threadId, draftRevision);
    return { messageId: receipt.id, status: receipt.status, draftRevision: draftAfter };
  }

  /**
   * Whether the host would send `text` to exactly the cats `expectTo` names now. Not when it would refuse the
   * text as it stands (`requiresConfirmation`: an @-ed cat it cannot run), or would route it to other cats.
   * Unavailable cats it merely mentions (one @-ed earlier, while it routes a plain message elsewhere) do not
   * stop a send.
   */
  async function checkRecipients(threadId: string, text: string, expectTo: readonly string[]): Promise<{ ok: true } | { ok: false; error: HttpError }> {
    let preview;
    try {
      preview = await previewRouting(s.upstream, threadId, text);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (preview.requiresConfirmation)
      return { ok: false, error: new HttpError(409, 'target_unavailable', 'Cat Café cannot reach a cat this message @-mentions') };
    const now = new Set(preview.targetCats);
    if (now.size !== expectTo.length || expectTo.some((id) => !now.has(id)))
      return {
        ok: false,
        error: new HttpError(409, 'recipients_changed', 'Whom this goes to changed since it was shown', {
          targets: preview.targetCats.map((catId) => ({ catId, name: s.store.catNames(catId).name })),
        }),
      };
    return { ok: true };
  }

  /**
   * What the host received with this clientId (its acceptance receipt, cat-cafe
   * `GET /api/threads/:id/message-attempts/:key`), else null when it does not know it: not proof that no send
   * with it is still on its way. A lookup that fails throws: the outcome stays unknown (502).
   */
  async function receiptOf(threadId: string, clientId: string): Promise<Receipt | null> {
    let res: { status?: unknown; userMessage?: { id?: unknown; timestamp?: unknown } } | null;
    try {
      res = await s.upstream.json('GET', `/api/threads/${encodeURIComponent(threadId)}/message-attempts/${encodeURIComponent(clientId)}`);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (res?.status === 'unknown') return null;
    const id = res?.userMessage?.id;
    const at = res?.userMessage?.timestamp;
    if (!RECEIPT_STATUSES.has(res?.status as string) || typeof id !== 'string' || !id || typeof at !== 'number')
      throw new HttpError(502, 'upstream_error', 'Cat Café answered a message receipt of an unknown shape');
    return { status: res!.status as Receipt['status'], id, at };
  }

  async function stop(threadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const executionId = str(body.executionId, 300);
    const invocationId = str(body.invocationId, 300);
    if (!executionId || !invocationId) throw new HttpError(400, 'bad_request', 'executionId and invocationId are required');
    let execution = s.store.executions.get(executionId);
    if (!execution) {
      await s.sync.refreshExecutionsNow().catch(() => {});
      execution = s.store.executions.get(executionId);
    }
    const catId =
      execution?.threadId === threadId
        ? execution.catId
        : [...(s.store.activity.get(threadId) ?? [])].find(([, a]) => a.executionId === executionId)?.[0];
    if (!catId) throw new HttpError(409, 'execution_not_active', 'That run has already finished');
    let response: { status: number; body: unknown };
    try {
      response = await s.upstream.send(
        'POST',
        `/api/threads/${encodeURIComponent(threadId)}/executions/live/${encodeURIComponent(executionId)}/cancel`,
        { catId, expectedInvocationId: invocationId },
      );
    } catch (error) {
      throw upstreamFailure(error);
    }
    const b = (response.body ?? {}) as { code?: string; cancelled?: boolean };
    if (response.status === 409 && b.code === 'EXECUTION_REPLACED') throw new HttpError(409, 'execution_replaced', 'It has already started a new round');
    if (response.status === 409) throw new HttpError(409, 'execution_not_active', 'That run has already finished');
    if (response.status === 503) throw new HttpError(503, 'stop_unavailable', 'Stopping is unavailable right now; try again');
    if (response.status === 404) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
    if (response.status !== 200) throw new HttpError(502, 'upstream_error', `Cat Café answered ${response.status}`);
    if (b.cancelled === false) throw new HttpError(409, 'execution_not_active', 'That run has already finished');
    void s.sync.refreshExecutionsNow().catch(() => {});
    sendJson(res, 200, {});
  }

  /**
   * The phone sent the text of the host draft it showed at `revision`: take that text out of the draft,
   * the same way as `PUT .../draft` with empty text. The phone sends text only, so attachments and a reply
   * target stay for the desktop (the host's clear would drop them); a draft that changed since, or holds
   * nothing, is not written. Returns the host draft revision after this, or null when it is not known.
   * Never fails the send.
   */
  async function takeSentText(threadId: string, revision: number): Promise<number | null> {
    try {
      const current = await readDraft(s.upstream, threadId);
      if (current.revision !== revision || (!current.text && !current.contentBlocks?.length && !current.replyTo)) return current.revision;
      const written = await writeDraftText(s.upstream, threadId, current, '');
      // Someone typed between the read and the write: their words stay; report where the draft is now.
      return written.kind === 'saved' ? written.revision : (await readDraft(s.upstream, threadId)).revision;
    } catch (error) {
      s.log('warn', 'mobile gateway: could not take the sent text out of the draft', { error: String(error) });
      return null;
    }
  }

  async function conversation(threadId: string, res: ServerResponse): Promise<void> {
    await refreshConversation(threadId);
    const [page, draft, defaultIds] = await Promise.all([
      history(threadId, CONVERSATION_PAGE),
      draftOf(threadId),
      defaultRecipientIdsOf(threadId),
    ]);
    const presenter = s.sync.presenter();
    const children = presenter.children(threadId);
    const phoneFocused = [...(s.phoneFocus?.values() ?? [])].includes(threadId);
    const defaultRecipients = defaultIds
      ?.map((catId) => presenter.cat(catId))
      .filter((cat): cat is CatRef => cat !== null);
    const inThread: string[] = [];
    const seenCats = new Set<string>();
    for (let i = page.messages.length - 1; i >= 0; i--) {
      const a = page.messages[i]?.author;
      if (a?.kind === 'cat' && a.catId && !seenCats.has(a.catId)) {
        seenCats.add(a.catId);
        inThread.push(a.catId);
      }
    }
    for (const id of s.store.inThreadCatIds(threadId)) {
      if (!seenCats.has(id)) {
        seenCats.add(id);
        inThread.push(id);
      }
    }
    sendJson(res, 200, {
      conversation: presenter.conversation(threadId),
      children: { total: children.total, running: children.running },
      hasMore: page.hasMore,
      messages: page.messages,
      processView: processViewOf(s.store.threads.get(threadId)?.bubbleCli),
      draft,
      phoneFocused,
      inThreadCatIds: inThread,
      ...(defaultRecipients ? { defaultRecipients } : {}),
    });
  }

  /** `POST /v1/conversations`: create a new empty conversation on the host (idempotent when `clientId` is given). */
  async function createConversation(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const rawClientId = body.clientId === undefined || body.clientId === null ? undefined : str(body.clientId, 64);
    if (body.clientId !== undefined && body.clientId !== null && (!rawClientId || !UUID.test(rawClientId))) {
      throw new HttpError(400, 'bad_request', 'clientId must be a UUID');
    }
    const title = body.title === undefined || body.title === null ? undefined : str(body.title, 200)?.trim();
    if (body.title !== undefined && body.title !== null && !title) {
      throw new HttpError(400, 'bad_request', 'title must be a non-empty string of at most 200 characters');
    }
    const preferredCats = optionalPreferredCats(body.preferredCats) ?? [];
    requireNotRevoked(device);
    let created: UpstreamThread;
    try {
      created = await createThread(s.upstream, {
        ...(rawClientId ? { idempotencyKey: rawClientId.toLowerCase() } : {}),
        ...(title ? { title } : {}),
        ...(preferredCats.length > 0 ? { preferredCats } : {}),
      });
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!created || typeof created.id !== 'string' || !created.id) {
      throw new HttpError(502, 'upstream_error', 'Cat Café created a conversation without an id');
    }
    s.store.upsertThread(created);
    s.sync.changed();
    sendJson(res, 201, { conversation: s.sync.presenter().conversation(created.id) });
  }

  /** `GET .../messages/:messageId/process`: the reply's tool calls, never their arguments. */
  async function processDetail(threadId: string, messageId: string, res: ServerResponse): Promise<void> {
    await requireConversation(threadId);
    const cursor = s.store.cursorOf(threadId, messageId) ?? cursorFor(messageId);
    let message;
    try {
      message = await findMessage(s.upstream, threadId, messageId, cursor ? Number(cursor.split(':')[0]) : null);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!message) throw new HttpError(404, 'message_not_found', 'No such message in this conversation');
    sendJson(res, 200, { messageId, ...processSteps(message.toolEvents) });
  }

  /** `PUT .../process-view` `{"view"}`: stored on the host thread as `bubbleCli`, shared with the desktop. */
  async function setProcessView(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (body.view !== 'brief' && body.view !== 'detail') throw new HttpError(400, 'bad_request', 'view must be brief or detail');
    requireNotRevoked(device);
    await requireConversation(threadId);
    requireNotRevoked(device);
    let thread: UpstreamThread;
    const sent = s.store.threadsMark();
    try {
      thread = await s.upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { bubbleCli: bubbleCliOf(body.view) });
    } catch (error) {
      throw upstreamFailure(error);
    }
    void takeThreadAnswer(s.store, s.upstream, thread, sent).catch((error) => s.log('warn', 'mobile gateway: thread read failed', { error: String(error) }));
    sendJson(res, 200, { conversationId: threadId, processView: processViewOf(thread.bubbleCli) });
  }

  function draftChanged(res: ServerResponse, draft: HostDraft): void {
    sendJson(res, 409, {
      code: 'draft_changed',
      message: 'The draft changed on another device; here is the current one',
      draft: { text: draft.text, revision: draft.revision },
    });
  }

  /** `PUT .../draft` `{"text", "expectedRevision"}`: replace only the text of the host draft. */
  async function putDraft(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const text = body.text;
    const expected = body.expectedRevision;
    if (typeof text !== 'string' || text.length > DRAFT_MAX_CHARS) throw new HttpError(400, 'bad_request', 'text must be a string of at most 100000 characters');
    if (!isRevision(expected)) throw new HttpError(400, 'bad_request', 'expectedRevision must be a non-negative integer');
    requireNotRevoked(device);
    await requireConversation(threadId);
    try {
      const current = await readDraft(s.upstream, threadId);
      if (current.revision !== expected) return draftChanged(res, current);
      const written = await writeDraftText(s.upstream, threadId, current, text);
      if (written.kind === 'changed') return draftChanged(res, await readDraft(s.upstream, threadId));
      sendJson(res, 200, { text, revision: written.revision });
    } catch (error) {
      throw upstreamFailure(error);
    }
  }

  /** `PATCH /v1/conversations/:id` `{"title"}`: rename a conversation on the host and update home. */
  async function renameConversation(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const title = str(body.title, 200)?.trim();
    if (!title) throw new HttpError(400, 'bad_request', 'title must be 1 to 200 non-blank characters');
    requireNotRevoked(device);
    await requireConversation(threadId);
    requireNotRevoked(device);
    let thread: UpstreamThread;
    const sent = s.store.threadsMark();
    try {
      thread = await s.upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { title });
    } catch (error) {
      throw upstreamFailure(error);
    }
    await takeThreadAnswer(s.store, s.upstream, thread, sent);
    s.sync.changed();
    sendJson(res, 200, { conversation: s.sync.presenter().conversation(threadId) });
  }

  const avatar = createAvatarRoute(s);
  const home = createHomeRoutes(s, { requireNotRevoked, requireConversation });
  const homeHappening = createHomeHappeningRoutes(s, { requireNotRevoked, requireConversation });
  const homeSettings = createHomeSettingsRoutes(s, { requireNotRevoked, requireConversation });
  const routingPreview = createRoutingPreviewRoute(s, requireConversation);
  const works = createWorksRoutes(s, { requireNotRevoked });
  const tasks = createTasksRoutes(s, { requireNotRevoked, requireConversation });
  const todo = createTodoRoutes(s, { requireNotRevoked });

  function decodeSegment(raw: string): string {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, 'bad_request', 'Malformed path segment');
    }
  }

  async function ready(): Promise<void> {
    if (!(await s.sync.whenReady(READY_WAIT_MS))) throw new HttpError(503, 'warming_up', 'The gateway is still reading Cat Café; try again shortly');
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://gateway.local');
    const method = req.method ?? 'GET';
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (method === 'POST' && path === '/v1/pair') return pair(req, res);

    const device = await requireDevice(req);
    if (method === 'POST' && path === '/v1/devices/watch') return pairWatch(device, req, res);
    if (method === 'GET' && path === '/v1/events') {
      const last = req.headers['last-event-id'];
      // No await between this check and attach: a revoke cannot slip in and leave a stream open.
      requireNotRevoked(device);
      s.hub.attach(res, device.deviceId, typeof last === 'string' ? last : undefined);
      return;
    }
    if (method === 'POST' && path === '/v1/focus') {
      const body = await readJson(req);
      const conversationId = body.conversationId === null || body.conversationId === undefined ? null : str(body.conversationId, 300);
      if (body.conversationId !== null && body.conversationId !== undefined && !conversationId)
        throw new HttpError(400, 'bad_request', 'conversationId must be a string or null');
      // The body was read after the key check: a revoke may have landed meanwhile.
      requireNotRevoked(device);
      s.focus.set(device.deviceId, conversationId);
      if (device.platform === 'ios') s.phoneFocus?.set(device.deviceId, conversationId);
      s.sync.focusChanged();
      return sendJson(res, 200, {});
    }
    const avatarMatch = path.match(/^\/v1\/avatars\/([^/]+)$/);
    if (method === 'GET' && avatarMatch) return avatar(decodeSegment(avatarMatch[1]!), res);
    if (path === '/v1/home/happening-now') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      if (url.search) throw new HttpError(400, 'bad_request', 'Unsupported Happening now query parameter');
      return homeHappening.projection(res);
    }
    const homeHold = path.match(/^\/v1\/home\/holds\/([^/]+)$/);
    if (homeHold) {
      if (url.search) throw new HttpError(400, 'bad_request', 'Unsupported hold query parameter');
      const taskId = decodeSegment(homeHold[1]!);
      if (method === 'GET') return homeHappening.holdStatus(taskId, res);
      if (method === 'DELETE') return homeHappening.holdCancel(taskId, device, res);
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    const homeTrajectory = path.match(/^\/v1\/conversations\/([^/]+)\/trajectory\/([^/]+)$/);
    if (method === 'GET' && homeTrajectory) {
      return homeHappening.trajectory(decodeSegment(homeTrajectory[1]!), decodeSegment(homeTrajectory[2]!), res);
    }
    const homeTranscript = path.match(/^\/v1\/home\/sessions\/([^/]+)\/invocations\/([^/]+)$/);
    if (method === 'GET' && homeTranscript) {
      return homeHappening.transcript(decodeSegment(homeTranscript[1]!), decodeSegment(homeTranscript[2]!), res);
    }
    const homeCancel = path.match(/^\/v1\/conversations\/([^/]+)\/executions\/([^/]+)\/cancel$/);
    if (method === 'POST' && homeCancel) {
      return homeHappening.liveCancel(decodeSegment(homeCancel[1]!), decodeSegment(homeCancel[2]!), device, req, res);
    }
    const homePortrait = path.match(/^\/v1\/home\/portraits\/([^/]+)(\/image)?$/);
    if (method === 'GET' && homePortrait) {
      const catId = decodeSegment(homePortrait[1]!);
      return homePortrait[2] ? homeSettings.portraitImage(catId, url, res) : homeSettings.portraits(catId, url, res);
    }
    if (method === 'GET' && path === '/v1/media') return serveMedia(s.upstream, url, res);
    if (path === '/v1/ui/shell-copy') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.shellCopy(req, res);
    }

    await ready();
    if (method === 'GET' && path === '/v1/home') return sendJson(res, 200, s.sync.presenter().home());
    if (method === 'GET' && path === '/v1/cats') return sendJson(res, 200, { cats: s.sync.presenter().mentionCats() });
    if (method === 'GET' && path === '/v1/cats/metadata') return todo.catsMetadata(res);
    if (method === 'GET' && path === '/v1/config/thread-attention') return todo.threadAttentionConfig(res);

    // Explicit allowlisted To-do / Approval Hub / Batch 1 Producer passthrough routes.
    if (path === '/v1/todo') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.ownerAttention(url, res);
    }
    if (path === '/v1/todo/actions') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.ownerAttentionActions(device, req, res);
    }
    if (path === '/v1/todo/history/mentions') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.handledMentions(url, res);
    }
    if (path === '/v1/todo/history/mentions/restore') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.restoreHandledMention(device, req, res);
    }
    const todoItemMatch = path.match(/^\/v1\/todo\/items\/([^/]+)$/);
    if (todoItemMatch) {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.ownerAttentionItem(decodeSegment(todoItemMatch[1]!), url, res);
    }
    if (path === '/v1/approval-hub/pending') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.approvalHubPending(res);
    }
    if (path === '/v1/approval-hub/settled/page') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.approvalHubSettledPage(url, res);
    }
    if (path === '/v1/proposals/request-revision') {
      if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return todo.requestRoundRevision(device, req, res);
    }
    const threadProposalMatch = path.match(/^\/v1\/proposals\/([^/]+)(\/(approve|reject|request-revision))?$/);
    if (threadProposalMatch) {
      const proposalId = decodeSegment(threadProposalMatch[1]!);
      const action = threadProposalMatch[3] as 'approve' | 'reject' | 'request-revision' | undefined;
      if (method === 'GET' && !action) return todo.getThreadProposal(proposalId, res);
      if (method === 'POST' && action) return todo.decideThreadProposal(proposalId, action, device, req, res);
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    const scheduleProposalMatch = path.match(/^\/v1\/schedule-proposals\/([^/]+)(\/(approve|reject))?$/);
    if (scheduleProposalMatch) {
      const proposalId = decodeSegment(scheduleProposalMatch[1]!);
      const action = scheduleProposalMatch[3] as 'approve' | 'reject' | undefined;
      if (method === 'GET' && !action) return todo.getScheduleProposal(proposalId, res);
      if (method === 'POST' && action) return todo.decideScheduleProposal(proposalId, action, device, req, res);
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    const original = path.match(/^\/v1\/(session-handoff|profile-updates)\/([^/]+)(?:\/(approve|reject))?$/);
    if (original) {
      const producer = original[1] as 'session-handoff' | 'profile-updates';
      const id = decodeSegment(original[2]!);
      const verb = original[3];
      if (method === 'GET' && !verb) return todo.getOriginalProposal(producer, id, res);
      if (method === 'POST' && (verb === 'approve' || verb === 'reject')) {
        return todo.decideOriginalProposal(producer, id, verb, device, req, res);
      }
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    const tasteProposalMatch = path.match(/^\/v1\/taste-proposals\/([^/]+)(\/(decision-preview|approve|reject))?$/);
    if (tasteProposalMatch) {
      const proposalId = decodeSegment(tasteProposalMatch[1]!);
      const sub = tasteProposalMatch[3];
      if (method === 'GET' && !sub) return todo.getTasteProposal(proposalId, false, res);
      if (method === 'GET' && sub === 'decision-preview') return todo.getTasteProposal(proposalId, true, res);
      if (method === 'POST' && (sub === 'approve' || sub === 'reject')) {
        return todo.decideTasteProposal(proposalId, sub, device, req, res);
      }
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    if (method === 'GET' && path === '/v1/works') return works.listWorks(url, res);
    const workMatch = path.match(/^\/v1\/works\/([^/]+)(\/(content|annotations))?$/);
    if (workMatch) {
      const ref = decodeURIComponent(workMatch[1]!);
      const sub = workMatch[3];
      if (method === 'GET' && !sub) return works.workDetail(ref, url, res);
      if (method === 'GET' && sub === 'content') return works.workContent(ref, url, req, res);
      if (method === 'GET' && sub === 'annotations') return works.getAnnotations(ref, url, res);
      if (method === 'POST' && sub === 'annotations') return works.createAnnotation(ref, device, req, res);
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    const taskMatch = path.match(/^\/v1\/tasks\/([^/]+)(\/(accept|stop))?$/);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]!);
      const sub = taskMatch[3];
      if (method === 'GET' && !sub) return tasks.taskDetail(taskId, res);
      if (method === 'PATCH' && !sub) return tasks.renameTask(taskId, device, req, res);
      if (method === 'POST' && sub === 'accept') return tasks.acceptTask(taskId, device, req, res);
      if (method === 'POST' && sub === 'stop') return tasks.stopTask(taskId, device, req, res);
      throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
    }
    if (method === 'POST' && path === '/v1/waiting/snooze') return home.snooze(device, req, res);
    if (method === 'POST' && path === '/v1/stale/dismiss') return home.dismiss(device, req, res);
    if (method === 'POST' && path === '/v1/ask/verdict') return home.verdict(device, req, res);
    if (method === 'GET' && path === '/v1/conversations') {
      if ((url.searchParams.get('scope') ?? 'all') !== 'all') throw new HttpError(400, 'bad_request', 'Only scope=all is supported');
      return sendJson(res, 200, s.sync.presenter().all(url.searchParams.get('cursor') ?? undefined, url.searchParams.get('q') ?? undefined));
    }
    if (method === 'POST' && path === '/v1/conversations') return createConversation(device, req, res);
    if (method === 'POST' && path === '/v1/conversations/routing-preview') return routingPreview.forNewThread(req, res);
    const groupMatch = path.match(/^\/v1\/groups\/([^/]+)$/);
    if (method === 'GET' && groupMatch) {
      const id = decodeURIComponent(groupMatch[1]!).replace(/^group:/, '');
      const body = s.sync.presenter().group(id);
      if (!body) throw new HttpError(404, 'group_not_found', 'No such group');
      return sendJson(res, 200, body);
    }
    const processMatch = path.match(/^\/v1\/conversations\/([^/]+)\/messages\/([^/]+)\/process$/);
    if (processMatch) {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      return processDetail(decodeURIComponent(processMatch[1]!), decodeURIComponent(processMatch[2]!), res);
    }
    const conv = path.match(/^\/v1\/conversations\/([^/]+)(\/(messages|stop|children|home|home-face|general|process-view|draft|routing-preview|read|tasks))?$/);
    if (!conv) throw new HttpError(404, 'not_found', 'No such endpoint');
    const threadId = decodeURIComponent(conv[1]!);
    const sub = conv[3];
    if (method === 'GET' && !sub) return conversation(threadId, res);
    if (method === 'PATCH' && !sub) return renameConversation(threadId, device, req, res);
    if (method === 'GET' && sub === 'tasks') return tasks.listConversationTasks(threadId, res);
    if (method === 'GET' && sub === 'messages') {
      await requireConversation(threadId);
      const limit = Math.min(MESSAGES_PAGE_MAX, Math.max(1, Number(url.searchParams.get('limit')) || MESSAGES_PAGE_DEFAULT));
      const beforeId = url.searchParams.get('before');
      const before = beforeId ? (s.store.cursorOf(threadId, beforeId) ?? cursorFor(beforeId)) : undefined;
      if (beforeId && !before) throw new HttpError(400, 'bad_cursor', 'Unknown message id for before');
      return sendJson(res, 200, await history(threadId, limit, before ?? undefined));
    }
    if (method === 'POST' && sub === 'messages') return sendMessage(threadId, req, res);
    if (method === 'POST' && sub === 'read') {
      // The phone showed the owner these messages at the end of this conversation, the app in front: each
      // goes to the host as it is, which moves his read position to the latest of them (Sync.markRead).
      const seen: unknown = (await readJson(req)).seen;
      const ids = Array.isArray(seen) && seen.length >= 1 && seen.length <= 50 ? seen.map((id) => str(id, 100)) : null;
      if (!ids || ids.some((id) => id === null)) throw new HttpError(400, 'bad_request', 'seen must be 1 to 50 message ids');
      await requireConversation(threadId);
      s.sync.markRead(threadId, ids as string[]);
      return sendJson(res, 202, {});
    }
    if (method === 'POST' && sub === 'stop') return stop(threadId, req, res);
    if (method === 'PATCH' && sub === 'home') return homeSettings.membership(threadId, device, req, res);
    if (method === 'PUT' && sub === 'home-face') return homeSettings.face(threadId, device, req, res);
    if (method === 'PUT' && sub === 'home') return home.setHome(threadId, device, req, res);
    if (method === 'PUT' && sub === 'general') return home.setGeneral(threadId, device, req, res);
    if (method === 'PUT' && sub === 'process-view') return setProcessView(threadId, device, req, res);
    if (method === 'GET' && sub === 'draft') return todo.conversationDraft(threadId, res);
    if (method === 'PUT' && sub === 'draft') return putDraft(threadId, device, req, res);
    if (method === 'POST' && sub === 'routing-preview') return routingPreview.forThread(threadId, req, res);
    if (method === 'GET' && sub === 'children') {
      await requireConversation(threadId);
      return sendJson(res, 200, s.sync.presenter().children(threadId));
    }
    throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await route(req, res);
    } catch (error) {
      if (error instanceof HttpError) return sendError(res, error.status, error.code, error.message, error.extra);
      s.log('warn', 'mobile gateway: request failed', { path: req.url?.split('?')[0], error: String(error) });
      sendError(res, 500, 'internal_error', 'The gateway hit an unexpected error');
    }
  };
}
