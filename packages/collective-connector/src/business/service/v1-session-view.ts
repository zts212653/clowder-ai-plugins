import type { ServiceState } from './state.js';
import { canMentionV1Binding, projectV1Presence, type V1EndpointPresence } from './v1-endpoints.js';
import type { V1Record } from './v1-model.js';
import { currentHuman, visible } from './v1-session-authority.js';

export function projectV1Session(session: V1Record['session'], humanId: string) {
  return { ...session, collapsedByHumanIds: session.collapsedByHumanIds.filter(id => id === humanId) };
}

export function listV1Sessions(state: ServiceState, collectiveId: string, token: string) {
  const human = currentHuman(state, token, collectiveId);
  const members = Object.values(state.memberships)
    .filter(member => member.collectiveId === collectiveId && member.status === 'active')
    .map(member => state.humans[member.humanId])
    .map(({ humanId, displayName, avatarUrl }) => ({ humanId, displayName, avatarUrl }));
  const sessions = Object.values(state.v1Sessions ?? {})
    .map(record => record.session)
    .filter(session => session.collectiveId === collectiveId && session.memberHumanIds.includes(human.humanId))
    .map(session => projectV1Session(session, human.humanId));
  return { sessions, members, humanId: human.humanId };
}

export function listV1ReturnTargets(state: ServiceState, connection: { collectiveId: string; connectionId: string }, humanId: string) {
  const { collectiveId, connectionId } = connection;
  return {
    targets: Object.values(state.v1Sessions ?? {}).map(record => record.session)
      .filter(session => session.collectiveId === collectiveId && session.status === 'active' &&
        session.memberHumanIds.includes(humanId))
      .map(({ sessionId, title }) => ({ connectionId, sessionId, title })),
  };
}

export function detailV1Session(state: ServiceState, endpoints: V1EndpointPresence, sessionId: string, token: string) {
  const record = visible(state, sessionId);
  const human = currentHuman(state, token, record.session.collectiveId);
  visible(state, sessionId, human.humanId);
  const connections = Object.values(state.connections).filter(connection =>
    connection.collectiveId === record.session.collectiveId && connection.authorizedHumanId === human.humanId &&
    connection.status === 'connected',
  );
  return {
    humanId: human.humanId,
    session: projectV1Session(record.session, human.humanId),
    bindings: record.bindings.map(binding => {
      const { allowedProjectPaths, publicResources, ...identity } = binding;
      return {
        ...identity,
        acceptsMention: canMentionV1Binding(state, endpoints, binding),
        publicResources: binding.authTier === 'chat_only' ? [] : publicResources ?? [],
        ...(human.humanId === binding.ownerHumanId ? { allowedProjectPaths } : {}),
      };
    }),
    approvals: record.approvals.filter(approval => approval.ownerHumanId === human.humanId),
    messages: projectV1Presence(record, endpoints),
    localCats: connections.flatMap(({ connectionId }) =>
      (endpoints.get(connectionId)?.cats ?? []).map(cat => ({ ...cat, connectionId })),
    ),
  };
}
