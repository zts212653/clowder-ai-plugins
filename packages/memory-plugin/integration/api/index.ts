import type { FastifyInstance } from 'fastify';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type { MemoryPluginHost } from './domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { createProfileMemoryProvider } from './domains/plugin/host-surface/memory/profile-memory-provider.js';
import type { createConfiguredEmbeddingClient } from './domains/services/embedding-client-selection.js';
import type { MessageSearchReader } from './routes/memory/message-search-provider.js';
import type { MemoryCueInvocationReadOptions } from './routes/memory-cue-invocation-read.js';
import type { CallbackRoutesOptions } from './routes/callbacks.js';
import { evidenceRoutes } from './routes/evidence.js';
import { entityMemoryOwnerRoutes } from './routes/entity-memory-owner.js';
import { createEntityProposalReader } from './routes/entity-memory-proposals.js';
import { entityProposalPluginRoutes } from './routes/memory/entity-proposal-plugin-routes.js';
import { eventCorrectionPluginRoutes } from './routes/memory/event-correction-plugin-routes.js';
import { peopleOwnerPluginRoutes } from './routes/memory/people-owner-plugin-routes.js';
import { registerPeopleProposalDecisions } from './routes/memory/people-proposal-plugin-routes.js';
import { tasteProposalPluginRoutes } from './routes/memory/taste-proposal-plugin-routes.js';
import { profileMemoryOwnerRoutes } from './routes/profile-memory-owner.js';
import { eventsRoutes } from './routes/events.js';
import { memoryRoutes } from './routes/memory.js';
import { memoryPublishRoutes } from './routes/memory-publish.js';
import { recallMetricsRoutes } from './routes/recall-metrics.js';
import { reflectRoutes } from './routes/reflect.js';
import { libraryRoutes } from './routes/library.js';
import { randomUUID } from 'node:crypto';
import { registerCallbackMemoryRoutes } from './routes/callback-memory-routes.js';
import { type CallbackReadProfileDeps, registerCallbackReadProfileRoutes } from './routes/callback-read-profile-routes.js';
import { registerCallbackRememberRoutes } from './routes/callback-remember-routes.js';
import { registerCuePluginCallbacks } from './routes/memory/cue-callback-routes.js';

import { createMemoryApprovalAdapter } from './domains/approval-hub/adapters/memory-approval-adapter.js';
import { bindLegacyApprovalProducer } from './domains/approval-hub/ApprovalProducerRegistry.js';

type CommonPorts = Pick<CallbackRoutesOptions, 'registry'|'socketManager'|'messageStore'> &
  Required<Pick<CallbackRoutesOptions,'threadStore'|'agentKeyRegistry'>> & {
    provider: MemoryPluginHost;
    profileMemory: ReturnType<typeof createProfileMemoryProvider>;
    messageSearchService: MessageSearchReader;
  };
type BrowserPorts = CommonPorts & Pick<MemoryCueInvocationReadOptions,'invocationRecordStore'|'turnExecutionStore'> & {
  redisClient: RedisClient|null;
  operationsThreadId: string;
  ownerUserId: string;
  documentEmbeddingClient: ReturnType<typeof createConfiguredEmbeddingClient>;
};
type CallbackPorts = CommonPorts & Pick<CallbackRoutesOptions,'messageSearchAnswerService'|'cloudReturnGrantStore'> & {
  ownerDisplayName(userId: string): string;
  profileRelationshipKey: CallbackReadProfileDeps['relationshipKey'];
};
export function approvals(provider: MemoryPluginHost) {
  return Object.fromEntries((['F221', 'F231', 'F276', 'F321', 'F260'] as const).map(id => [
    id, {
      ...bindLegacyApprovalProducer(createMemoryApprovalAdapter(id, provider)),
      available: () => provider.isReady(),
    },
  ]));
}

export async function registerBrowser(app: FastifyInstance, ports: BrowserPorts) {
  const { provider: memoryProvider, ownerUserId: privateUserId, threadStore, messageStore,
    profileMemory, messageSearchService, socketManager, invocationRecordStore, turnExecutionStore,
    registry, agentKeyRegistry, redisClient, operationsThreadId } = ports;
  const { documentEmbeddingClient } = ports;
  // Evidence search (SQLite) + reindex endpoint (D-11) + F-4 federated search + F188 rebuild
  await app.register(evidenceRoutes, {
    callbackRegistry: registry,
    evidenceSearchProvider: memoryProvider,
    publishedOwnerUserId: privateUserId,
    recordSearchExperiment: (input, signal) => memoryProvider.recordSearchExperiment(input, privateUserId, signal),
    readIndexStatus: (options) =>
      memoryProvider.readIndexStatus('g0', privateUserId, {
        ...options,
        generationSelection: documentEmbeddingClient.getGenerationSelection(),
      }),
    isProjectIndexAvailable: () => memoryProvider.hasProjectIndexWriter(),
    getEmbeddingService: documentEmbeddingClient.getService,
  });
  const entityProposalReads = createEntityProposalReader(memoryProvider);
  const profileMemorySourceReaders = { threadStore, messageStore };
  const entityMemorySourceReaders = { threadStore, messageStore };
  const { createMatterCueReadProvider, createMatterRouteProvider } = await import('./routes/memory-matter-provider.js');
  const matterRouteProvider = createMatterRouteProvider(memoryProvider, (userId) =>
    socketManager?.emitToUser(userId, 'memory_matter_changed', {}),
  );
  const { readMatterReceipt } = createMatterCueReadProvider(memoryProvider);
  // F200 Phase B: Recall metrics API
  await app.register(recallMetricsRoutes, {
    lifecycleProvider: { ownerUserId: privateUserId, provider: memoryProvider },
    trajectoryProvider: { ownerUserId: privateUserId, provider: memoryProvider },
    metricsProvider: memoryProvider,
    recallThreadEvents: { provider: memoryProvider },
    readAnchors: memoryProvider.readRecallAnchors.bind(memoryProvider),
    refreshAnchors: memoryProvider.refreshRecallAnchors.bind(memoryProvider),
    messageStore,
    threadStore,
  });
  const { memoryCueInvocationReadRoutes } = await import('./routes/memory-cue-invocation-read.js');
  const { memoryMatterRoutes } = await import('./routes/memory-matter-routes.js');
  await app.register(memoryMatterRoutes, { provider: matterRouteProvider });
  const readInvocationCues = memoryProvider.readInvocationCues.bind(memoryProvider);
  await app.register(memoryCueInvocationReadRoutes, {
    readMatterReceipt,
    readInvocationCues,
    threadStore,
    invocationRecordStore,
    turnExecutionStore,
  });
  const { memoryCueSourceSummaryRoutes } = await import('./routes/memory-cue-source-summary.js');
  await app.register(memoryCueSourceSummaryRoutes, { provider: memoryProvider });
  const { tastePluginBrowserRoutes } = await import('./routes/memory/taste-browser-plugin-routes.js');
  const { createTasteBrowseProvider } = await import('./domains/plugin/host-surface/memory/taste-browse-provider.js');
  const tasteBrowse = createTasteBrowseProvider(memoryProvider);
  await app.register(tastePluginBrowserRoutes, { ownerUserId: privateUserId, provider: memoryProvider });
  await app.register(peopleOwnerPluginRoutes, { ownerUserId: privateUserId, provider: memoryProvider });
  await app.register(entityMemoryOwnerRoutes, {
    ownerUserId: privateUserId,
    provider: memoryProvider,
    ownerActionProvider: memoryProvider,
    proposalStore: entityProposalReads,
    sourceReaders: entityMemorySourceReaders,
  });
  const { readProfileProposalsByTarget, registerProfileProposalPluginDecisions } = await import(
    './routes/memory/profile-proposal-plugin-routes.js'
  );
  await app.register(profileMemoryOwnerRoutes, {
    ownerUserId: privateUserId,
    store: profileMemory,
    ownerActionProvider: memoryProvider,
    readProposals: readProfileProposalsByTarget(memoryProvider),
    sourceReaders: profileMemorySourceReaders,
  });
  registerProfileProposalPluginDecisions(app, memoryProvider, (userId, proposal) => {
    socketManager?.emitToUser(userId, 'proposal_updated', proposal);
  });
  const { memoryCurationProxyRoutes } = await import('./routes/memory/curation-routes.js');
  await app.register(memoryCurationProxyRoutes, {
    ownerUserId: privateUserId,
    operationsThreadId,
    provider: memoryProvider,
  });
  registerPeopleProposalDecisions(app, memoryProvider, (owner, status) =>
    socketManager?.emitToUser(owner, 'proposal_updated', status),
  );
  await app.register(entityProposalPluginRoutes, {
    provider: memoryProvider,
    registry,
    notifyDecision: (owner, decision) => socketManager?.emitToUser(owner, 'proposal_updated', decision),
  });
  await app.register(tasteProposalPluginRoutes, {
    provider: memoryProvider,
    registry,
    notifyDecision: (owner, decision) => socketManager?.emitToUser(owner, 'proposal_updated', decision),
  });
  await app.register(eventCorrectionPluginRoutes, {
    provider: memoryProvider,
    registry,
    notifyDecision: (owner, decision) => socketManager?.emitToUser(owner, 'proposal_updated', decision),
  });
  const { createMemoryRouteProvider } = await import('./routes/memory-route-provider.js');
  await app.register(memoryRoutes, {
    memoryStore: createMemoryRouteProvider(memoryProvider),
    threadStore,
    deploymentOwnerUserId: privateUserId,
  });
  await app.register(eventsRoutes, {
    ownerAction: { ownerUserId: privateUserId, provider: memoryProvider },
    eventPageProvider: memoryProvider,
    socketEmit: (event, data, room) => {
      socketManager?.broadcastToRoom(room, event, data);
    },
    // F227 (砚砚 R2 P1): MCP callback auth for the cat_cafe_teleport callbackPost path.
    callbackRegistry: registry,
    agentKeyRegistry,
    threadStore,
  });
  const { perspectivesPluginRoutes } = await import('./routes/memory/perspectives-plugin-routes.js');
  await app.register(perspectivesPluginRoutes, { ownerUserId: privateUserId, provider: memoryProvider });

  const { f163GovernanceRoutes } = await import('./routes/memory/f163-governance-routes.js');
  await app.register(f163GovernanceRoutes, {
    ownerUserId: privateUserId,
    registry,
    dispatch: memoryProvider.dispatchGovernance.bind(memoryProvider),
  });

  const { distillationPluginRoutes } = await import('./routes/memory/distillation-plugin-routes.js');
  await app.register(distillationPluginRoutes, {
    ownerUserId: privateUserId,
    run: (request, userId) =>
      memoryProvider.dispatchGovernance(request, {
        userId,
        catId: 'user',
        threadId: 'default',
        invocationId: randomUUID(),
        assertCurrent: async () => {},
      }),
  });
  await app.register(reflectRoutes, { reflectMemory: memoryProvider.reflect.bind(memoryProvider) });

  const { libraryReadProvider } = await import('./routes/memory/library-read-provider.js');
  const readLibrary = libraryReadProvider(memoryProvider, privateUserId);

  const { knowledgePluginRoutes } = await import('./routes/memory/knowledge-plugin-routes.js');
  await app.register(knowledgePluginRoutes, { ownerUserId: privateUserId, run: readLibrary });

  const { memoryPageReadRoutes } = await import('./routes/memory-page-read.js');
  await app.register(memoryPageReadRoutes, {
    ownerUserId: privateUserId,
    readLibrary,
    searchSources: { pageDocumentsProvider: memoryProvider, readLibrary, tasteBrowse, messageSearchService },
    recallProvider: memoryProvider,
    recallSources: { threadStore },
    readRecallStats: (input) => memoryProvider.readRecallStats(input, privateUserId),
    provider: memoryProvider,
  });

  await app.register(libraryRoutes, {
    readLibrary,
    libraryWriteProvider: memoryProvider,
    recallUsageProvider: memoryProvider,
    privateOwnerUserId: privateUserId,
    ...(redisClient ? { redis: redisClient } : {}),
  });

  // Memory governance (publish workflow)
  await app.register(memoryPublishRoutes, { provider: memoryProvider, registry });

}

export async function registerCallbacks(app: FastifyInstance, ports: CallbackPorts) {
  const { provider, ownerDisplayName, registry, agentKeyRegistry, socketManager } = ports;
  const { createMatterRouteProvider } = await import('./routes/memory-matter-provider.js');
  const opts = { ...ports, profileProposalProvider: provider, peopleProposalProvider: { provider, ownerDisplayName },
    memoryCueProvider: provider, profileReadUsageProvider: provider, documentSearch: provider,
    reflectMemory: provider.reflect.bind(provider),
    matterRouteProvider: createMatterRouteProvider(provider, userId=>socketManager?.emitToUser(userId,'memory_matter_changed',{})),
  };
  // F332: bounded facade over the original memory submission routes.
  registerCallbackRememberRoutes(app, { registry, messageStore: opts.messageStore, socketManager });

  // F231 Phase C: Cat-side profile-update proposal callback
  if (opts.profileProposalProvider) {
    const { registerProfileProposalPluginCapture } = await import('./routes/memory/profile-proposal-plugin-routes.js');
    registerProfileProposalPluginCapture(app, opts.profileProposalProvider, registry, (userId, proposal) => {
      socketManager.emitToUser(userId, 'proposal_created', proposal);
    });
  }

  if (opts.peopleProposalProvider) {
    const { registerPeopleProposalCapture } = await import('./routes/memory/people-proposal-plugin-routes.js');
    registerPeopleProposalCapture(app, opts.peopleProposalProvider, registry);
    const { registerPeopleDeferredCallbacks } = await import('./routes/memory/people-deferred-plugin-routes.js');
    registerPeopleDeferredCallbacks(app, opts.peopleProposalProvider.provider, registry);
    const { registerPeopleCallbackReadRoutes } = await import('./routes/memory/people-callback-read-routes.js');
    const { registerPeopleCallbackMutationRoutes } = await import('./routes/memory/people-callback-mutation-routes.js');
    registerPeopleCallbackReadRoutes(app, opts.peopleProposalProvider.provider, registry, agentKeyRegistry);
    registerPeopleCallbackMutationRoutes(app, opts.peopleProposalProvider.provider, registry, agentKeyRegistry);
  }

  if (opts.memoryCueProvider) registerCuePluginCallbacks(app, opts.memoryCueProvider, registry);
  if (opts.profileRelationshipKey) {
    registerCallbackReadProfileRoutes(app, {
      relationshipKey: opts.profileRelationshipKey,
      readUsageProvider: opts.profileReadUsageProvider,
      profileMemory: opts.profileMemory,
    });
  }
  await registerCallbackMemoryRoutes(app, {
    cloudReturnGrantStore: opts.cloudReturnGrantStore,
    registry,
    messageSearchAnswerService: opts.messageSearchAnswerService,
    documentSearch: opts.documentSearch,
    messageSearchService: opts.messageSearchService,
    matterRouteProvider: opts.matterRouteProvider,
    ...(opts.threadStore ? { threadStore: opts.threadStore } : {}),
    reflectMemory: opts.reflectMemory,
  });
}
