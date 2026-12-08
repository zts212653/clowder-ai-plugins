import {
  type MemorySearchAnswerPublicationPort,
  type SearchAnswerPublicationBinding,
  type SearchAnswerPublicationFailure,
  type SearchAnswerPublicationMessage,
  type SearchAnswerPublicationResult,
  type SearchAnswerPublicationScope,
  searchAnswerPublicationDispatchSchema,
  searchAnswerPublicationMessageSchema,
  searchAnswerPublicationProjectionSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import {
  type AnswerProducer,
  type SearchAnswerWrite,
  answerDigest,
  answerProducerKey,
  writeSearchAnswer,
} from '@clowder-ai/plugin-memory-contract/search-answer';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
type Scope = Exclude<SearchAnswerPublicationScope, { kind: 'recover' }>;
type Draft = Extract<Scope, { kind: 'prepare' }>;
type Post = Extract<Scope, { kind: 'prepare_post' | 'publish_post' }>;
type Destination = { ownerUserId: string; threadId: string };
type Target = Parameters<MemorySearchAnswerPublicationPort['readAnswerMessage']>[0]['target'];
type Publication = {
  publication_ref: string;
  owner_user_id: string;
  producer_key: string;
  producer_cat_id: string;
  invocation_id: string | null;
  target_thread_id: string;
  request_digest: string;
  state: 'searching' | 'prepared' | 'failed';
  response_json: string | null;
  response_digest: string | null;
  bound_message_id: string | null;
  block_id: string | null;
};

const snapshotShape = z.object({
  searchId: z.string().min(1),
  results: z
    .object({
      threadId: z.string().min(1),
      messageId: z.string().min(1),
      contentRevision: z.string().min(1),
    })
    .array()
    .max(20),
});
const noDraft = { kind: 'failure', error: 'unavailable' } as const;
const noDestination = {
  kind: 'failure',
  error: 'access_denied',
  message: 'Answer destination unavailable',
  statusCode: 403,
} as const;
const missingSelections = {
  kind: 'failure',
  error: 'selection_invalid',
  message: 'Select source quotations before preparing a new answer',
  statusCode: 409,
} as const;
const aborted = (signal: AbortSignal): SearchAnswerPublicationFailure =>
  signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
    ? { kind: 'failure', error: 'timeout' }
    : noDraft;
const attachment = (attached: boolean): SearchAnswerPublicationResult => ({ kind: 'attachment', attached });

function snapshot(json: string | null, expectedDigest?: string | null) {
  if (!json || json.length > 24_000) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (expectedDigest !== undefined && answerDigest(value) !== expectedDigest) return null;
    const parsed = snapshotShape.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const cardId = (row: Publication) => `search-answer-${row.publication_ref.slice(-32)}`;
function binding(row: Publication, blockId: string | null = row.block_id): SearchAnswerPublicationBinding | null {
  return row.response_digest && blockId
    ? { v: 1, publicationRef: row.publication_ref, blockId, responseDigest: row.response_digest }
    : null;
}
function matches(message: SearchAnswerPublicationMessage | null, wanted: SearchAnswerPublicationBinding | null) {
  const actual = message?.binding;
  return Boolean(
    message?.hasCandidateCard &&
      wanted &&
      actual &&
      actual.blockId === wanted.blockId &&
      actual.publicationRef === wanted.publicationRef &&
      actual.responseDigest === wanted.responseDigest &&
      actual.forwardedFromMessageId === wanted.forwardedFromMessageId,
  );
}
function owns(row: Publication, destination: Destination, producer: AnswerProducer) {
  return (
    row.owner_user_id === destination.ownerUserId &&
    row.target_thread_id === destination.threadId &&
    row.producer_key === answerProducerKey(producer)
  );
}

export async function dispatchSearchAnswerPublication(
  storage: Storage,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemorySearchAnswerPublicationPort,
  value: unknown,
  actionSignal?: AbortSignal,
): Promise<SearchAnswerPublicationResult> {
  searchAnswerPublicationDispatchSchema.parse(value);
  const scope = await native.dispatchScope();
  const requestSignal = scope.kind === 'recover' ? undefined : scope.signal;
  const signal =
    actionSignal && requestSignal ? AbortSignal.any([actionSignal, requestSignal]) : (actionSignal ?? requestSignal);
  if (scope.kind !== 'recover') {
    const actor = await source.caller();
    if (
      actor.userId !== scope.ownerUserId ||
      actor.threadId !== scope.threadId ||
      actor.viewer.type !== 'cat' ||
      actor.viewer.catId !== scope.producer.catId ||
      (scope.kind === 'publish_response' && scope.producer.kind !== 'invocation')
    )
      throw new Error('memory_search_answer_publication_access_denied');
  }
  await source.assertCurrent();
  signal?.throwIfAborted();
  const { db } = storage;
  const get = db.prepare<[string, string], Publication>(
    'SELECT * FROM message_search_answer_publications WHERE publication_ref=? AND owner_user_id=?',
  );
  const forOperation = db.prepare<[string, string], Publication>(
    'SELECT * FROM message_search_answer_publications WHERE operation_key=? AND owner_user_id=?',
  );
  const forInvocation = db.prepare<[string, string, string], Publication>(
    'SELECT * FROM message_search_answer_publications WHERE owner_user_id=? AND producer_cat_id=? AND invocation_id=?',
  );
  const write = (owner: string, input: SearchAnswerWrite['input'], failedClaim = false) =>
    storage.runWrite(async () => {
      // A post-selection abort records only its captured operation's failure, without the unaccepted snapshot.
      if (!failedClaim) {
        await source.assertCurrent();
        signal?.throwIfAborted();
      }
      return db.transaction(() => writeSearchAnswer(db, owner, input)).immediate();
    });
  const checkDestination = ({ ownerUserId, threadId }: Destination) =>
    native.checkDestination({ ownerUserId, threadId });
  const readMessage = async (destination: Destination, row: Publication, target: Target, expectedBlockId?: string) =>
    searchAnswerPublicationMessageSchema.nullable().parse(
      await native.readAnswerMessage({
        ownerUserId: destination.ownerUserId,
        threadId: destination.threadId,
        publicationRef: row.publication_ref,
        blockId: expectedBlockId ?? row.block_id ?? cardId(row),
        target,
      }),
    );
  const observes = (row: Publication) => {
    if (row.bound_message_id && row.block_id && row.response_digest)
      return write(row.owner_user_id, {
        kind: 'observe',
        ref: row.publication_ref,
        messageId: row.bound_message_id,
        blockId: row.block_id,
        responseDigest: row.response_digest,
      });
    return Promise.resolve(undefined);
  };
  const project = async (row: Publication & { response_json: string }, purpose: 'draft' | 'bind') =>
    searchAnswerPublicationProjectionSchema.parse(
      await native.projectAnswerSnapshot({
        ownerUserId: row.owner_user_id,
        publicationRef: row.publication_ref,
        responseJson: row.response_json,
        purpose,
      }),
    );
  const validResponse = (
    row: Publication | undefined,
  ): row is Publication & { response_json: string; response_digest: string } =>
    !!row?.response_json &&
    !!row.response_digest &&
    row.state === 'prepared' &&
    !!snapshot(row.response_json, row.response_digest);
  const attach = async (
    destination: Destination,
    producer: AnswerProducer,
    messageId: string,
    value: SearchAnswerPublicationBinding,
  ) => {
    await source.assertCurrent();
    signal?.throwIfAborted();
    return native.attachAnswerMessage({
      ownerUserId: destination.ownerUserId,
      threadId: destination.threadId,
      catId: producer.catId,
      messageId,
      binding: value,
    });
  };

  async function publish(
    destination: Destination,
    producer: AnswerProducer,
    row: Publication | undefined,
    message: SearchAnswerPublicationMessage | null,
  ) {
    if (
      !validResponse(row) ||
      !message ||
      !owns(row, destination, producer) ||
      message.threadId !== destination.threadId ||
      !message.readable ||
      message.agentCatId !== producer.catId ||
      (message.stream
        ? !message.response?.completed || message.response.invocationId !== producer.id
        : !message.explicitPost) ||
      (message.binding && message.binding.publicationRef !== row.publication_ref)
    )
      return false;
    if (!(await checkDestination(destination))) return false;
    const projected = await project(row, 'bind');
    if (projected.kind === 'failure') throw new Error(projected.message ?? 'Search answer source proof failed');
    const current = snapshot(projected.responseJson);
    if (!current || (snapshot(row.response_json)?.results.length && !current.results.length)) return false;
    const claimed = await write(row.owner_user_id, {
      kind: 'bind',
      ref: row.publication_ref,
      messageId: message.id,
      blockId: cardId(row),
    });
    if (claimed.status !== 'written' || !claimed.changed) return false;
    const next = get.get(row.publication_ref, row.owner_user_id);
    if (!next) return false;
    const expected = binding(next);
    if (!expected || !(await attach(destination, producer, message.id, expected))) return false;
    await observes(next);
    return true;
  }

  async function reconcile(row: Publication) {
    if (!row.invocation_id || row.state !== 'prepared') return;
    const destination = { ownerUserId: row.owner_user_id, threadId: row.target_thread_id };
    const message = await readMessage(
      destination,
      row,
      row.bound_message_id
        ? { kind: 'message', id: row.bound_message_id }
        : { kind: 'response', invocationId: row.invocation_id },
    );
    if (matches(message, binding(row))) {
      await observes(row);
      return;
    }
    if (message?.response?.completed)
      await publish(
        destination,
        { kind: 'invocation', id: row.invocation_id, catId: row.producer_cat_id },
        row,
        message,
      );
  }

  async function preparePost(
    command: Post,
    row: Publication | undefined,
    knownMessage?: SearchAnswerPublicationMessage,
  ) {
    if (!validResponse(row)) return null;
    const existingId = command.kind === 'publish_post' ? command.messageId : command.existingMessageId;
    const wanted = {
      v: 1 as const,
      publicationRef: row.publication_ref,
      blockId: cardId(row),
      responseDigest: row.response_digest,
    };
    const { request } = command;
    if (request.source) {
      if (
        !row.bound_message_id ||
        !row.block_id ||
        !(await native.proveForwardedAnswer({
          ownerUserId: command.ownerUserId,
          source: request.source,
          publicationRef: row.publication_ref,
          targetThreadId: row.target_thread_id,
          boundMessageId: row.bound_message_id,
          boundBlockId: row.block_id,
          responseDigest: row.response_digest,
          responseJson: row.response_json,
        }))
      )
        return null;
    } else if (!owns(row, command, command.producer) || (row.bound_message_id && row.bound_message_id !== existingId))
      return null;
    const existing =
      knownMessage ??
      (existingId ? await readMessage(command, row, { kind: 'message', id: existingId }, wanted.blockId) : null);
    return existing && !existing.hasCandidateCard ? null : wanted;
  }

  async function prepareDraft(command: Draft): Promise<SearchAnswerPublicationResult> {
    if (!(await checkDestination(command))) return noDestination;
    const owner = command.ownerUserId;
    const requestDigest = answerDigest({
      input: command.input,
      targetThreadId: command.threadId,
      acceptedUseRef: command.acceptedUseRef,
      ...(command.selections ? { selections: command.selections } : {}),
    });
    const operationKey = answerDigest([owner, answerProducerKey(command.producer), command.operationId]);
    let row = forOperation.get(operationKey, owner);
    if (!row) {
      if (!command.selections) return missingSelections;
      const selected = searchAnswerPublicationProjectionSchema.parse(await native.prepareSelectedAnswer());
      if (selected.kind === 'failure') return selected;
      if (!snapshot(selected.responseJson)) return noDraft;
      const claim = {
        kind: 'claim' as const,
        producer: command.producer,
        operationId: command.operationId,
        targetThreadId: command.threadId,
        requestDigest,
      };
      let available = false;
      let finalError: unknown;
      try {
        signal?.throwIfAborted();
        available = await checkDestination(command);
        signal?.throwIfAborted();
      } catch (error) {
        finalError = error;
      }
      const result =
        available && !finalError
          ? await write(owner, { ...claim, initial: { state: 'prepared', responseJson: selected.responseJson } })
          : await write(owner, { ...claim, initial: { state: 'failed' } }, true);
      if (result.status === 'invocation_conflict') return { kind: 'failure', error: 'invocation_conflict' };
      if (signal?.aborted) return aborted(signal);
      if (finalError) throw finalError;
      if (!available) return noDestination;
      row = result.status === 'claimed' ? get.get(result.ref, owner) : undefined;
      if (!row) return noDraft;
    }
    if (row.request_digest !== requestDigest) return { kind: 'failure', error: 'operation_conflict' };
    const publicationRef = row.publication_ref;
    if (row.state !== 'prepared')
      return { kind: 'draft', status: row.state === 'searching' ? 'pending' : 'failed', publicationRef };
    await reconcile(row);
    const currentRow = get.get(publicationRef, owner);
    const unavailable = { kind: 'draft', status: 'unavailable', publicationRef } as const;
    if (!validResponse(currentRow)) return unavailable;
    const published =
      currentRow.bound_message_id &&
      matches(
        await readMessage(command, currentRow, {
          kind: 'message',
          id: currentRow.bound_message_id,
        }),
        binding(currentRow),
      );
    const result = await project(currentRow, 'draft');
    if (result.kind === 'failure') return result;
    const view = snapshot(result.responseJson);
    if (!view || (snapshot(currentRow.response_json)?.results.length && !view.results.length)) return unavailable;
    return {
      ...result,
      kind: 'draft',
      status: published ? 'published' : 'prepared',
      publicationRef,
      searchId: view.searchId,
      readRefs: view.results.map(({ threadId, messageId, contentRevision }) => ({
        kind: 'message',
        threadId,
        messageId,
        expectedRevision: contentRevision,
      })),
    };
  }

  if (scope.kind === 'prepare') return prepareDraft(scope);
  if (scope.kind === 'prepare_post') {
    if (!(await checkDestination(scope))) return noDestination;
    return {
      kind: 'post_plan',
      binding: await preparePost(scope, get.get(scope.request.publicationRef, scope.ownerUserId)),
    };
  }
  if (scope.kind === 'publish_post') {
    const row = get.get(scope.request.publicationRef, scope.ownerUserId);
    if (!row) return attachment(false);
    const message = await readMessage(scope, row, { kind: 'message', id: scope.messageId }, cardId(row));
    if (!message || !message.explicitPost || message.agentCatId !== scope.producer.catId) return attachment(false);
    if (!(await checkDestination(scope))) return noDestination;
    const plan = await preparePost(scope, row, message);
    if (!plan) return attachment(false);
    if (!scope.request.source) return attachment(await publish(scope, scope.producer, row, message));
    return attachment(
      !!row.bound_message_id &&
        (await attach(scope, scope.producer, message.id, {
          ...plan,
          forwardedFromMessageId: row.bound_message_id,
        })),
    );
  }
  if (scope.kind === 'publish_response') {
    const row = forInvocation.get(scope.ownerUserId, scope.producer.catId, scope.producer.id);
    return attachment(
      !!row &&
        (await publish(
          scope,
          scope.producer,
          row,
          await readMessage(scope, row, {
            kind: 'message',
            id: scope.messageId,
          }),
        )),
    );
  }

  const { pass } = db
    .prepare<[], { pass: number }>(
      "SELECT COALESCE(MAX(recovery_order),0)+1 AS pass FROM message_search_answer_publications WHERE invocation_id IS NOT NULL AND state='prepared' AND recovery_order IS NOT NULL",
    )
    .get()!;
  const pending = db.prepare<[number], Publication>(
    "SELECT * FROM message_search_answer_publications WHERE invocation_id IS NOT NULL AND state='prepared' AND recovery_order<? ORDER BY recovery_order,publication_ref LIMIT 100",
  );
  let scanned = 0;
  let deferred = 0;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const page = pending.all(pass);
    for (const row of page) {
      if (Date.now() >= deadline || scanned >= 1_000) return { kind: 'recovery', scanned, deferred, hasMore: true };
      scanned++;
      try {
        await reconcile(row);
      } catch {
        deferred++;
      }
      await write(row.owner_user_id, { kind: 'defer', ref: row.publication_ref, pass });
    }
    if (page.length < 100) return { kind: 'recovery', scanned, deferred, hasMore: false };
  }
}
