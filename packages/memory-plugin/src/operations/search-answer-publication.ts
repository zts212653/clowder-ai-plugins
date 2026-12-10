import {
  type SearchAnswerPublicationBinding,
  type SearchAnswerPublicationDispatch,
  type SearchAnswerPublicationFailure,
  type SearchAnswerPublicationMessage,
  type SearchAnswerPublicationResult,
  searchAnswerPublicationDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import {
  type AnswerProducer,
  answerDigest,
  answerProducerKey,
  type SearchAnswerWrite,
  writeSearchAnswer,
} from '@clowder-ai/plugin-memory-contract/search-answer';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import {
  type AnswerPublicationMessaging,
  attachPublicationCard,
  readPublicationMessage,
} from '../message-search/answer-publication-messaging.js';
import { AnswerSelectionError } from '../message-search/answer-selected-quote.js';
import { selectPublishedAnswer } from '../message-search/answer-selection.js';
import { boundSavedSearchAnswer } from '../message-search/answer-snapshot-envelope.js';
import { savedSearchAnswerSchema } from '../message-search/answer-snapshot-schema.js';
import { projectSavedSearchAnswer } from '../message-search/answer-snapshot-source.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
type Scope = SearchAnswerPublicationDispatch['input'] & Destination & { producer: AnswerProducer };
type Draft = Extract<Scope, { kind: 'prepare' }>;
type Post = Extract<Scope, { kind: 'prepare_post' | 'publish_post' }>;
type Destination = { ownerUserId: string; threadId: string };
type Target = { kind: 'message'; id: string } | { kind: 'response'; invocationId: string };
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
  messaging: AnswerPublicationMessaging,
  actor: PluginActionContext | undefined,
  value: unknown,
  decisionRepository?: string,
): Promise<SearchAnswerPublicationResult> {
  const { input } = searchAnswerPublicationDispatchSchema.parse(value);
  if (
    !actor ||
    !actor.producerKind ||
    !actor.userId ||
    !actor.catId ||
    !actor.threadId ||
    !actor.invocationId ||
    actor.catId === 'user' ||
    (input.kind === 'publish_response' && actor.producerKind !== 'invocation')
  )
    throw new Error('memory_search_answer_publication_access_denied');
  const caller = actor;
  const deadlineAt = Date.now() + 15_000;
  const timeout = AbortSignal.timeout(15_000);
  const signal = caller.signal ? AbortSignal.any([caller.signal, timeout]) : timeout;
  const scope = {
    ...input,
    ownerUserId: caller.userId,
    threadId: caller.threadId,
    producer: {
      kind: caller.producerKind === 'agent-key' ? 'agent_key' : 'invocation',
      id: caller.invocationId,
      catId: caller.catId,
    },
  } satisfies Scope;
  const invocationSource = caller.originTriggerMessageId
    ? { threadId: caller.threadId, messageId: caller.originTriggerMessageId }
    : caller.acceptedSource;
  const check = async () => {
    signal.throwIfAborted();
    await caller.assertCurrent();
    signal.throwIfAborted();
  };
  await check();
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
        await check();
        signal?.throwIfAborted();
      }
      return db.transaction(() => writeSearchAnswer(db, owner, input)).immediate();
    });
  const checkDestination = async ({ ownerUserId, threadId }: Destination) => {
    if (ownerUserId !== caller.userId || threadId !== caller.threadId) return false;
    await check();
    return true;
  };
  const readMessage = async (destination: Destination, row: Publication, target: Target, expectedBlockId?: string) =>
    readPublicationMessage(
      messaging,
      destination.ownerUserId,
      target.kind === 'message'
        ? { threadId: destination.threadId, messageId: target.id }
        : { threadId: destination.threadId, invocationId: target.invocationId },
      { publicationRef: row.publication_ref, blockId: expectedBlockId ?? row.block_id ?? cardId(row) },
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
  const project = async (
    row: Publication & { response_json: string },
    purpose: 'draft' | 'bind',
    references: readonly { threadId: string; messageId: string }[] = [],
    validate: () => Promise<boolean> = async () => {
      await check();
      return true;
    },
  ) => {
    const saved = savedSearchAnswerSchema.safeParse(JSON.parse(row.response_json));
    if (!saved.success || (scope.kind === 'prepare' && scope.input.query !== saved.data.query)) return noDraft;
    const origin = purpose === 'draft' ? invocationSource : undefined;
    const proof = await projectSavedSearchAnswer(
      db,
      saved.data,
      undefined,
      origin ? [...references, origin] : references,
      messaging,
      signal,
      deadlineAt,
      decisionRepository,
      validate,
      origin,
    );
    return proof
      ? {
          kind: 'projection' as const,
          responseJson: proof.responseJson,
          changedSources: proof.changedSources,
          decisionUpdated: proof.decisionUpdated,
        }
      : noDraft;
  };
  const validResponse = (
    row: Publication | undefined,
  ): row is Publication & { response_json: string; response_digest: string } =>
    !!row?.response_json &&
    !!row.response_digest &&
    row.state === 'prepared' &&
    !!snapshot(row.response_json, row.response_digest);
  const attach = async (destination: Destination, messageId: string, value: SearchAnswerPublicationBinding) => {
    await check();
    return attachPublicationCard(messaging, destination.threadId, messageId, value);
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
    if (projected.kind === 'failure') return false;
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
    if (!expected || !(await attach(destination, message.id, expected))) return false;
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

  async function proveForwarded(
    row: Publication & { response_json: string },
    source: { messageId: string; blockId: string },
  ) {
    const original = binding(row);
    if (!original || !row.bound_message_id) return false;
    const originalCoordinate = { threadId: row.target_thread_id, messageId: row.bound_message_id };
    const located = await messaging.get(source.messageId);
    if (located?.id !== source.messageId || located.userId !== caller.userId) return false;
    const sourceCoordinate = { threadId: located.threadId, messageId: located.id };
    const validate = async () => {
      await check();
      const candidate = await readPublicationMessage(messaging, caller.userId, sourceCoordinate, {
        publicationRef: original.publicationRef,
        blockId: source.blockId,
      });
      const forwarded = candidate?.binding?.forwardedFromMessageId;
      if (
        !matches(candidate, {
          ...original,
          blockId: source.blockId,
          ...(forwarded ? { forwardedFromMessageId: forwarded } : {}),
        })
      )
        return false;
      if (
        forwarded
          ? forwarded !== originalCoordinate.messageId
          : sourceCoordinate.messageId !== originalCoordinate.messageId ||
            sourceCoordinate.threadId !== originalCoordinate.threadId
      )
        return false;
      return matches(await readPublicationMessage(messaging, caller.userId, originalCoordinate, original), original);
    };
    return (await project(row, 'bind', [sourceCoordinate, originalCoordinate], validate)).kind === 'projection';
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
      if (!row.bound_message_id || !row.block_id || !(await proveForwarded(row, request.source))) return null;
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
      if (
        command.acceptedUseRef &&
        (caller.acceptedSource?.threadId !== command.threadId ||
          caller.acceptedSource.messageId !== command.acceptedUseRef)
      )
        return { kind: 'failure', error: 'accepted_use_required' };
      let responseJson: string;
      try {
        const selected = await selectPublishedAnswer(
          db,
          messaging,
          command.input.query,
          command.selections,
          command.producer.catId,
          {
            signal,
            deadlineAt,
            decisionRepository,
            invocationSource,
            requireSource: check,
          },
        );
        responseJson = JSON.stringify(boundSavedSearchAnswer(selected, 23_000));
      } catch (error) {
        if (error instanceof AnswerSelectionError)
          return { kind: 'failure', error: 'selection_invalid', message: error.message, statusCode: 409 };
        if (error instanceof Error && error.name === 'TimeoutError') return { kind: 'failure', error: 'timeout' };
        if (signal.aborted) return aborted(signal);
        throw error;
      }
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
          ? await write(owner, { ...claim, initial: { state: 'prepared', responseJson } })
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
    if (result.kind === 'failure') return result.error === 'unavailable' ? unavailable : result;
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
        (await attach(scope, message.id, {
          ...plan,
          forwardedFromMessageId: row.bound_message_id,
        })),
    );
  }
  const row = forInvocation.get(scope.ownerUserId, scope.producer.catId, scope.producer.id);
  if (!row) return attachment(false);
  const response = await readMessage(scope, row, { kind: 'response', invocationId: scope.producer.id });
  if (response?.id !== scope.messageId) return attachment(false);
  if (matches(response, binding(row))) {
    await observes(row);
    return attachment(true);
  }
  if (row.bound_message_id && row.bound_message_id !== response.id) {
    await reconcile(row);
    return attachment(false);
  }
  return attachment(await publish(scope, scope.producer, row, response));
}
